package main

import (
	"net/http"
	"os"
	"time"

	"github.com/getsentry/sentry-go"
	sentryhttp "github.com/getsentry/sentry-go/http"
)

// initErrorTracking starts the Sentry SDK (Sentry or a self-hosted GlitchTip/Sentry) only when SENTRY_DSN is set.
// Nothing from a delivery leaves the installation: no request (body, headers, URL), no breadcrumbs, no PII,
// no tracing. Events carry the panic or error and its stack.
func initErrorTracking() (bool, error) {
	dsn := os.Getenv("SENTRY_DSN")
	if dsn == "" {
		return false, nil
	}
	release := os.Getenv("RIFFLE_RELEASE")
	if release == "" {
		release = os.Getenv("IMAGE_TAG")
	}
	err := sentry.Init(sentry.ClientOptions{
		Dsn:              dsn,
		Environment:      os.Getenv("SENTRY_ENVIRONMENT"),
		Release:          release,
		SendDefaultPII:   false,
		EnableTracing:    false,
		TracesSampleRate: 0,
		MaxBreadcrumbs:   -1,
		BeforeSend:       scrubEvent,
	})
	return err == nil, err
}

func scrubEvent(e *sentry.Event, _ *sentry.EventHint) *sentry.Event {
	e.Request = nil
	e.Breadcrumbs = nil
	e.User = sentry.User{}
	return e
}

// withErrorTracking reports a handler panic, then re-panics so net/http's own recovery still applies.
func withErrorTracking(enabled bool, h http.Handler) http.Handler {
	if !enabled {
		return h
	}
	return sentryhttp.New(sentryhttp.Options{Repanic: true, WaitForDelivery: false, Timeout: 2 * time.Second}).Handle(h)
}
