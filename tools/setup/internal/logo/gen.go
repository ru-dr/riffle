//go:build ignore

// gen.go turns the logo into terminal art: two pixel rows per text row, drawn with the upper half block (▀)
// in 24-bit colour (foreground = top pixel, background = bottom pixel). Run from tools/setup/internal/logo:
//
//	rsvg-convert -w 96 ../../../../.github/assets/logo-dark.svg -o /tmp/logo.png && go run gen.go /tmp/logo.png > logo.ans
package main

import (
	"fmt"
	"image/png"
	"os"
	"strings"
)

func main() {
	f, err := os.Open(os.Args[1])
	if err != nil {
		panic(err)
	}
	img, err := png.Decode(f)
	if err != nil {
		panic(err)
	}
	b := img.Bounds()
	px := func(x, y int) (r, g, bl uint8, on bool) {
		if y >= b.Max.Y {
			return 0, 0, 0, false
		}
		cr, cg, cb, ca := img.At(x, y).RGBA()
		if ca < 0x8000 {
			return 0, 0, 0, false
		}
		// un-premultiply
		return uint8(cr * 0xff / ca), uint8(cg * 0xff / ca), uint8(cb * 0xff / ca), true
	}
	var out strings.Builder
	for y := b.Min.Y; y < b.Max.Y; y += 2 {
		var line strings.Builder
		for x := b.Min.X; x < b.Max.X; x++ {
			tr, tg, tb, ton := px(x, y)
			br, bg, bb, bon := px(x, y+1)
			switch {
			case ton && bon:
				fmt.Fprintf(&line, "\x1b[38;2;%d;%d;%dm\x1b[48;2;%d;%d;%dm▀\x1b[0m", tr, tg, tb, br, bg, bb)
			case ton:
				fmt.Fprintf(&line, "\x1b[38;2;%d;%d;%dm▀\x1b[0m", tr, tg, tb)
			case bon:
				fmt.Fprintf(&line, "\x1b[38;2;%d;%d;%dm▄\x1b[0m", br, bg, bb)
			default:
				line.WriteString(" ")
			}
		}
		out.WriteString(strings.TrimRight(line.String(), " ") + "\n")
	}
	fmt.Print(out.String())
}
