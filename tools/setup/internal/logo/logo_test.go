package logo

import (
	"strings"
	"testing"

	"github.com/muesli/termenv"
)

func TestArt(t *testing.T) {
	if w := Width(); w < 60 || w > 100 {
		t.Errorf("width %d, want 60-100 columns", w)
	}
	if Plain() == Art {
		t.Error("the art should carry colour")
	}
}

func TestFor(t *testing.T) {
	if strings.Contains(For(termenv.ANSI256), ";2;") {
		t.Error("256-colour art still has true colour sequences")
	}
	if For(termenv.Ascii) != Plain() {
		t.Error("Ascii should be plain")
	}
}
