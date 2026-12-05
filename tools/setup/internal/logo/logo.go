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

// Art is the logo in 24-bit colour half blocks (96 columns, 9 rows).
//
//go:embed logo.ans
var Art string

var sgr = regexp.MustCompile("\x1b\\[[0-9;]*m")

// Plain is the logo's shape without colour, for terminals with NO_COLOR.
func Plain() string { return sgr.ReplaceAllString(Art, "") }

// Width is the widest line in columns.
func Width() int {
	w := 0
	for _, l := range strings.Split(Plain(), "\n") {
		if n := len([]rune(l)); n > w {
			w = n
		}
	}
	return w
}

var rgb = regexp.MustCompile("\x1b\\[(38|48);2;([0-9]+);([0-9]+);([0-9]+)m")

// For returns the art for a colour profile: as is in true colour, nearest colours in 256 or 16, plain in Ascii.
func For(p termenv.Profile) string {
	switch p {
	case termenv.TrueColor:
		return Art
	case termenv.Ascii:
		return Plain()
	}
	return rgb.ReplaceAllStringFunc(Art, func(s string) string {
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
