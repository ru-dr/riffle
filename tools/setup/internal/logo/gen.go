//go:build ignore

// gen.go turns the logo into terminal art with quadrant blocks: each character cell is 2×2 pixels drawn with one
// of ▘▝▖▗▀▄▌▐▚▞▛▜▙▟█ in 24-bit colour (at most two colours per cell: the glyph's foreground and its background).
// A terminal cell is about twice as tall as wide, so the image is rendered at 2 pixels per column and 2 per row
// with its height halved, which keeps the logo's proportions. Run from tools/setup/internal/logo:
//
//	rsvg-convert -w 256 -h 24 --keep-aspect-ratio=false ../../../../.github/assets/logo-dark.svg -o /tmp/l.png
//	go run gen.go /tmp/l.png > logo.ans               # 128 columns, 12 rows
//	(logo_small.ans: -w 192 -h 18, 96 columns, 9 rows)
package main

import (
	"fmt"
	"image/png"
	"os"
	"strings"
)

type px struct {
	r, g, b float64
	on      bool
}

// glyph for a 4-bit mask: bit 0 top-left, 1 top-right, 2 bottom-left, 3 bottom-right.
var glyph = [16]string{" ", "▘", "▝", "▀", "▖", "▌", "▞", "▛", "▗", "▚", "▐", "▜", "▄", "▙", "▟", "█"}

func lum(p px) float64 { return 0.2126*p.r + 0.7152*p.g + 0.0722*p.b }

func avg(ps []px) px {
	var a px
	for _, p := range ps {
		a.r, a.g, a.b = a.r+p.r, a.g+p.g, a.b+p.b
	}
	n := float64(len(ps))
	return px{a.r / n, a.g / n, a.b / n, true}
}

func dist(a, b px) float64 {
	return (a.r-b.r)*(a.r-b.r) + (a.g-b.g)*(a.g-b.g) + (a.b-b.b)*(a.b-b.b)
}

func rgb(p px) string { return fmt.Sprintf("%d;%d;%d", uint8(p.r+0.5), uint8(p.g+0.5), uint8(p.b+0.5)) }

func main() {
	f, err := os.Open(os.Args[1])
	if err != nil {
		panic(err)
	}
	img, err := png.Decode(f)
	if err != nil {
		panic(err)
	}
	bd := img.Bounds()
	at := func(x, y int) px {
		if x >= bd.Max.X || y >= bd.Max.Y {
			return px{}
		}
		r, g, b, a := img.At(x, y).RGBA()
		if a < 0x7000 {
			return px{}
		}
		return px{float64(r*0xff/a) / 1, float64(g*0xff/a) / 1, float64(b*0xff/a) / 1, true}
	}
	var out strings.Builder
	for y := bd.Min.Y; y < bd.Max.Y; y += 2 {
		var line strings.Builder
		for x := bd.Min.X; x < bd.Max.X; x += 2 {
			cell := [4]px{at(x, y), at(x+1, y), at(x, y+1), at(x+1, y+1)}
			var on []px
			for _, p := range cell {
				if p.on {
					on = append(on, p)
				}
			}
			switch {
			case len(on) == 0:
				line.WriteString(" ")
				continue
			case len(on) < 4:
				// Some of the cell is empty: the glyph covers the drawn pixels in their average colour and the
				// terminal's own background shows through the rest.
				mask := 0
				for i, p := range cell {
					if p.on {
						mask |= 1 << i
					}
				}
				fmt.Fprintf(&line, "\x1b[38;2;%sm%s\x1b[0m", rgb(avg(on)), glyph[mask])
				continue
			}
			// All four drawn: split into two colour groups (2-means seeded by the darkest and lightest pixel).
			lo, hi := cell[0], cell[0]
			for _, p := range cell {
				if lum(p) < lum(lo) {
					lo = p
				}
				if lum(p) > lum(hi) {
					hi = p
				}
			}
			mask := 0
			for it := 0; it < 3; it++ {
				var a, b []px
				mask = 0
				for i, p := range cell {
					if dist(p, hi) < dist(p, lo) {
						a = append(a, p)
						mask |= 1 << i
					} else {
						b = append(b, p)
					}
				}
				if len(a) == 0 || len(b) == 0 {
					break
				}
				hi, lo = avg(a), avg(b)
			}
			if mask == 0 || mask == 15 {
				fmt.Fprintf(&line, "\x1b[38;2;%sm█\x1b[0m", rgb(avg(cell[:])))
				continue
			}
			fmt.Fprintf(&line, "\x1b[38;2;%sm\x1b[48;2;%sm%s\x1b[0m", rgb(hi), rgb(lo), glyph[mask])
		}
		out.WriteString(strings.TrimRight(line.String(), " ") + "\n")
	}
	fmt.Print(out.String())
}
