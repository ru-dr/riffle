// Package webhook checks that a delivery really comes from GitHub.
package webhook

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"strings"
)

// ErrBadSignature covers every failure so a caller learns nothing about which check failed.
var ErrBadSignature = errors.New("webhook signature does not match")

const prefix = "sha256="

// Verify checks the X-Hub-Signature-256 header in constant time.
func Verify(secret []byte, body []byte, header string) error {
	if len(secret) == 0 {
		return errors.New("webhook secret is empty")
	}
	if !strings.HasPrefix(header, prefix) {
		return ErrBadSignature
	}
	got, err := hex.DecodeString(strings.TrimPrefix(header, prefix))
	if err != nil || len(got) != sha256.Size {
		return ErrBadSignature
	}
	mac := hmac.New(sha256.New, secret)
	mac.Write(body)
	if !hmac.Equal(got, mac.Sum(nil)) {
		return ErrBadSignature
	}
	return nil
}

// Sign returns the header value GitHub would send for body (for tests).
func Sign(secret []byte, body []byte) string {
	mac := hmac.New(sha256.New, secret)
	mac.Write(body)
	return prefix + hex.EncodeToString(mac.Sum(nil))
}
