package steps

import (
	"archive/zip"
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
)

// datasetColumns are the columns the training notebook reads without a fallback (pipelines/training/outcome/
// pipeline.ipynb, prepare() and the split key). Missing feature columns are fine: it treats them as unknown.
// outcome_3class is the label; the repo miner fills it only when it runs with a GITHUB_TOKEN.
var datasetColumns = []string{"repo", "pr_number", "head_sha", "created_at", "closed_at", "author_email", "outcome_3class"}

// maxParquetFooter bounds how much of a file is read to find its columns.
const maxParquetFooter = 64 << 20

// parquetMissing reports which of cols the Parquet file lacks, reading only its footer. Each column name in the
// footer's schema is a Thrift string: a length byte (names under 128 bytes) followed by the name.
func parquetMissing(path string, cols []string) ([]string, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, fmt.Errorf("no such file: %s", path)
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return nil, err
	}
	head, tail := make([]byte, 4), make([]byte, 8)
	if st.Size() < 12 || readAt(f, head, 0) != nil || readAt(f, tail, st.Size()-8) != nil ||
		string(head) != "PAR1" || string(tail[4:]) != "PAR1" {
		return nil, fmt.Errorf("%s is not a Parquet file", path)
	}
	n := int64(binary.LittleEndian.Uint32(tail[:4]))
	if n <= 0 || n > maxParquetFooter || n > st.Size()-12 {
		return nil, fmt.Errorf("%s is not a readable Parquet file (footer of %d bytes)", path, n)
	}
	footer := make([]byte, n)
	if err := readAt(f, footer, st.Size()-8-n); err != nil {
		return nil, err
	}
	var missing []string
	for _, c := range cols {
		if !bytes.Contains(footer, append([]byte{byte(len(c))}, c...)) {
			missing = append(missing, c)
		}
	}
	return missing, nil
}

func readAt(f *os.File, b []byte, off int64) error {
	_, err := f.ReadAt(b, off)
	return err
}

// zipDatasetMember picks the dataset in a miner release zip the way the notebook's read_dataset does: the
// dataset_merged.parquet, else the first .parquet that is not a snapshot or commit table.
func zipDatasetMember(z *zip.Reader) *zip.File {
	var other *zip.File
	for _, f := range z.File {
		name := f.Name
		if strings.HasSuffix(name, "dataset_merged.parquet") {
			return f
		}
		if other == nil && strings.HasSuffix(name, ".parquet") && !strings.Contains(name, "snapshot") && !strings.Contains(name, "commit") {
			other = f
		}
	}
	return other
}

// VDataset checks DATASET_FILE: the repo miner's dataset table, as a .parquet holding the columns training needs, or
// a miner release .zip with one inside (its columns are checked when it is unpacked for upload).
func VDataset(v string) error {
	if strings.EqualFold(filepath.Ext(v), ".zip") {
		z, err := zip.OpenReader(v)
		if err != nil {
			return fmt.Errorf("%s is not a readable zip: %v", v, err)
		}
		defer z.Close()
		if zipDatasetMember(&z.Reader) == nil {
			return fmt.Errorf("%s holds no dataset_merged.parquet", v)
		}
		return nil
	}
	missing, err := parquetMissing(v, datasetColumns)
	if err != nil {
		return err
	}
	if len(missing) > 0 {
		return fmt.Errorf("%s lacks columns training needs: %s (it must be the repo miner's dataset table, e.g. dataset_merged.parquet)", v, strings.Join(missing, ", "))
	}
	return nil
}

// datasetParquet returns the Parquet file to upload for DATASET_FILE: the file itself, or the dataset unpacked
// from a release zip into dir (cleanup removes it). Either way its columns are checked.
func datasetParquet(file, dir string) (path string, cleanup func(), err error) {
	cleanup = func() {}
	if !strings.EqualFold(filepath.Ext(file), ".zip") {
		return file, cleanup, VDataset(file)
	}
	z, err := zip.OpenReader(file)
	if err != nil {
		return "", cleanup, fmt.Errorf("%s is not a readable zip: %v", file, err)
	}
	defer z.Close()
	m := zipDatasetMember(&z.Reader)
	if m == nil {
		return "", cleanup, fmt.Errorf("%s holds no dataset_merged.parquet", file)
	}
	path = filepath.Join(dir, "dataset_merged.parquet")
	if err := unzipTo(m, path); err != nil {
		os.Remove(path)
		return "", cleanup, fmt.Errorf("unpacking %s from %s: %w", m.Name, file, err)
	}
	cleanup = func() { os.Remove(path) }
	if err := VDataset(path); err != nil {
		cleanup()
		return "", func() {}, errors.New(strings.Replace(err.Error(), path, file+" ("+m.Name+")", 1))
	}
	return path, cleanup, nil
}

func unzipTo(m *zip.File, path string) error {
	r, err := m.Open()
	if err != nil {
		return err
	}
	defer r.Close()
	w, err := os.OpenFile(path, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	if _, err := io.Copy(w, r); err != nil {
		w.Close()
		return err
	}
	return w.Close()
}
