package briefkasten

import (
	"errors"
	"testing"
	"time"
)

func TestEachCodeHasItsStatus(t *testing.T) {
	cases := map[ErrorCode]int{
		CodeBadRequest: 400, CodeBadSignature: 400, CodeUnauthorized: 401, CodeForbidden: 403,
		CodeTenantSuspended: 403, CodeTermsNotAccepted: 400, CodeTermsVersionMismatch: 400,
		CodeNotFound: 404, CodeConflict: 409, CodeReadOnly: 409, CodeLimit: 403, CodeTooLarge: 413,
		CodeRateLimited: 429, CodeReceiptsRequired: 400, CodeUnavailable: 501,
	}
	for code, status := range cases {
		if got, known := statusOf(code); !known || got != status {
			t.Errorf("%s: %d", code, got)
		}
	}
	if _, known := statusOf("teapot"); known {
		t.Fatal("an unknown code is known")
	}
}

func TestAStatusNamesItsFirstCode(t *testing.T) {
	cases := map[int]ErrorCode{
		400: CodeBadRequest, 401: CodeUnauthorized, 403: CodeForbidden, 404: CodeNotFound,
		409: CodeConflict, 413: CodeTooLarge, 429: CodeRateLimited, 501: CodeUnavailable,
		500: CodeBadRequest, 503: CodeBadRequest,
	}
	for status, code := range cases {
		if got := codeOfStatus(status); got != code {
			t.Errorf("%d: %s", status, got)
		}
	}
}

func TestApiErrorOf(t *testing.T) {
	cases := []struct {
		name   string
		status int
		body   string
		want   Error
	}{
		{"the body's code and message", 403, `{"error":{"code":"tenant_suspended","message":"suspended","details":{"a":1}}}`,
			Error{Code: CodeTenantSuspended, Message: "suspended", Details: []byte(`{"a":1}`), Status: 403}},
		{"an unknown code takes the status's", 401, `{"error":{"code":"nope","message":"no"}}`,
			Error{Code: CodeUnauthorized, Message: "no", Status: 401}},
		{"a 503 is a bad_request with its status", 503, `{"error":{"code":"unavailable"}}`,
			Error{Code: CodeUnavailable, Message: "HTTP 503", Status: 503}},
		{"no JSON", 500, `<html>`, Error{Code: CodeBadRequest, Message: "HTTP 500", Status: 500}},
		{"an error that is not an object", 404, `{"error":"gone"}`, Error{Code: CodeNotFound, Message: "HTTP 404", Status: 404}},
		{"a code that is not a string", 429, `{"error":{"code":5,"message":7}}`, Error{Code: CodeRateLimited, Message: "HTTP 429", Status: 429}},
	}
	for _, c := range cases {
		got := apiErrorOf(c.status, []byte(c.body))
		if got.Code != c.want.Code || got.Message != c.want.Message || got.Status != c.want.Status || string(got.Details) != string(c.want.Details) {
			t.Errorf("%s: %+v", c.name, got)
		}
	}
}

func TestErrorsSayWhatHappened(t *testing.T) {
	err := error(newError(CodeUnauthorized, "no token"))
	var known *Error
	if !errors.As(err, &known) || known.Status != 401 || err.Error() != "briefkasten: unauthorized: no token" {
		t.Fatal(err)
	}
	running := &AlreadyRunning{Key: "evt_1", Remaining: time.Second}
	if running.Error() != "evt_1 is running elsewhere" {
		t.Fatal(running.Error())
	}
	failure := &ReceiptFailure{Message: "deploy failed (exit 2)", Receipt: ReceiptError{Message: "exit 2"}}
	if failure.Error() != "deploy failed (exit 2)" {
		t.Fatal(failure.Error())
	}
}
