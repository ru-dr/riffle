package tfplan

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
)

type rc struct {
	addr string
	acts []string
}

func planJSON(t *testing.T, changes ...rc) []byte {
	t.Helper()
	var list []map[string]any
	for _, c := range changes {
		list = append(list, map[string]any{"address": c.addr, "change": map[string]any{"actions": c.acts}})
	}
	b, err := json.Marshal(map[string]any{"resource_changes": list})
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestCountsAndRiskyResources(t *testing.T) {
	s, err := Parse(planJSON(t,
		rc{"google_a.one", []string{"create"}},
		rc{"google_a.two", []string{"create"}},
		rc{"google_b.x", []string{"update"}},
		rc{"google_c.y", []string{"delete", "create"}},
		rc{"google_d.z", []string{"create", "delete"}},
		rc{"google_e.w", []string{"delete"}},
		rc{"data.google_f.v", []string{"read"}},
		rc{"google_g.u", []string{"no-op"}},
	))
	if err != nil {
		t.Fatal(err)
	}
	if s.Add != 2 || s.Change != 1 || s.Replace != 2 || s.Destroy != 1 {
		t.Fatalf("counts: %+v", s)
	}
	if !slices.Equal(s.Replaces, []string{"google_c.y", "google_d.z"}) || !slices.Equal(s.Destroys, []string{"google_e.w"}) {
		t.Fatalf("addresses: %+v", s)
	}
	want := "2 to create, 1 to update, 2 to replace, 1 to destroy\n  replace google_c.y\n  replace google_d.z\n  delete google_e.w"
	if s.String() != want {
		t.Fatalf("String:\n%s\nwant:\n%s", s.String(), want)
	}
	if !s.HasChanges() {
		t.Fatal("HasChanges false")
	}
}

func TestNoChanges(t *testing.T) {
	for _, data := range [][]byte{planJSON(t, rc{"google_g.u", []string{"no-op"}}), []byte(`{}`)} {
		s, err := Parse(data)
		if err != nil {
			t.Fatal(err)
		}
		if s.HasChanges() {
			t.Fatalf("HasChanges true: %+v", s)
		}
		if !strings.HasPrefix(s.String(), "0 to create, 0 to update, 0 to replace, 0 to destroy") {
			t.Fatalf("String: %q", s.String())
		}
	}
}

func TestNeverPrintsValues(t *testing.T) {
	data := []byte(`{"resource_changes":[{"address":"google_secret_manager_secret_version.x",
		"change":{"actions":["delete","create"],"after":{"secret_data":"hunter2"}}}]}`)
	s, err := Parse(data)
	if err != nil {
		t.Fatal(err)
	}
	out := s.String() + " " + strings.Join(s.Replaces, " ")
	if strings.Contains(out, "hunter2") {
		t.Fatal("value printed")
	}
	if !strings.Contains(out, "replace google_secret_manager_secret_version.x") {
		t.Fatalf("missing replace line: %q", out)
	}
}

func TestInvalidJSON(t *testing.T) {
	if _, err := Parse([]byte("not json")); err == nil {
		t.Fatal("want error")
	}
}
