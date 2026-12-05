package logo

import (
	"strings"
	"testing"

	"github.com/muesli/termenv"
)

func TestArt(t *testing.T) {
	if w := Width(); w < 100 || w > 130 {
		t.Errorf("width %d, want 100-130 columns", w)
	}
	if w := width(Small); w < 60 || w > 100 {
		t.Errorf("small width %d, want 60-100 columns", w)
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

func TestFit(t *testing.T) {
	if Fit(200, termenv.TrueColor) != Art {
		t.Error("a wide terminal gets the large logo")
	}
	if Fit(100, termenv.TrueColor) != Small {
		t.Error("a 100-column terminal gets the small logo")
	}
	if Fit(40, termenv.TrueColor) != "" {
		t.Error("a narrow terminal gets no logo")
	}
}
