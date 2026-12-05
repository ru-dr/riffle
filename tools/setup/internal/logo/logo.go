// Package logo is the Riffle logo as terminal art, made from .github/assets/logo-dark.svg by gen.go.
package logo

import (
	_ "embed"
	"fmt"
	"regexp"
	"strconv"
	"strings"

	"github.com/muesli/termenv"
)

// Art is the logo in 24-bit colour half blocks (128 columns, 12 rows).
//
//go:embed logo.ans
var Art string

// Small is the same logo at 96 columns, 9 rows, for narrower terminals.
//
//go:embed logo_small.ans
var Small string

var sgr = regexp.MustCompile("\x1b\\[[0-9;]*m")

// Plain is the logo's shape without colour, for terminals with NO_COLOR.
func Plain() string { return sgr.ReplaceAllString(Art, "") }

// Width is the widest line of Art in columns.
func Width() int { return width(Art) }

func width(art string) int {
	w := 0
	for _, l := range strings.Split(sgr.ReplaceAllString(art, ""), "\n") {
		if n := len([]rune(l)); n > w {
			w = n
		}
	}
	return w
}

var rgb = regexp.MustCompile("\x1b\\[(38|48);2;([0-9]+);([0-9]+);([0-9]+)m")

// Fit returns the largest version that fits in cols columns, for a colour profile, or "" if none fits.
func Fit(cols int, p termenv.Profile) string {
	for _, a := range []string{Art, Small} {
		if width(a) <= cols {
			return forArt(a, p)
		}
	}
	return ""
}

// For returns Art for a colour profile: as is in true colour, nearest colours in 256 or 16, plain in Ascii.
func For(p termenv.Profile) string { return forArt(Art, p) }

func forArt(art string, p termenv.Profile) string {
	switch p {
	case termenv.TrueColor:
		return art
	case termenv.Ascii:
		return sgr.ReplaceAllString(art, "")
	}
	return rgb.ReplaceAllStringFunc(art, func(s string) string {
		m := rgb.FindStringSubmatch(s)
		hex := "#"
		for _, c := range m[2:5] {
			n, _ := strconv.Atoi(c)
			hex += fmt.Sprintf("%02x", n)
		}
		seq := p.Color(hex).Sequence(m[1] == "48")
		return "\x1b[" + seq + "m"
	})
}
