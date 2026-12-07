package briefkasten

import (
	"encoding/json"
	"strconv"
	"time"
)

// ErrorCode is one of the gateway API's error codes.
type ErrorCode string

// The API's error codes. A refusal whose body names no known code takes its status's code.
const (
	CodeBadRequest           ErrorCode = "bad_request"
	CodeBadSignature         ErrorCode = "bad_signature"
	CodeUnauthorized         ErrorCode = "unauthorized"
	CodeForbidden            ErrorCode = "forbidden"
	CodeTenantSuspended      ErrorCode = "tenant_suspended"
	CodeTermsNotAccepted     ErrorCode = "terms_not_accepted"
	CodeTermsVersionMismatch ErrorCode = "terms_version_mismatch"
	CodeNotFound             ErrorCode = "not_found"
	CodeConflict             ErrorCode = "conflict"
	CodeReadOnly             ErrorCode = "read_only"
	CodeLimit                ErrorCode = "limit"
	CodeTooLarge             ErrorCode = "too_large"
	CodeRateLimited          ErrorCode = "rate_limited"
	CodeReceiptsRequired     ErrorCode = "receipts_required"
	CodeUnavailable          ErrorCode = "unavailable"
)

// statusOf is a code's HTTP status, and whether the code is known.
func statusOf(code ErrorCode) (int, bool) {
	switch code {
	case CodeBadRequest, CodeBadSignature, CodeTermsNotAccepted, CodeTermsVersionMismatch,
		CodeReceiptsRequired:
		return 400, true
	case CodeUnauthorized:
		return 401, true
	case CodeForbidden, CodeTenantSuspended, CodeLimit:
		return 403, true
	case CodeNotFound:
		return 404, true
	case CodeConflict, CodeReadOnly:
		return 409, true
	case CodeTooLarge:
		return 413, true
	case CodeRateLimited:
		return 429, true
	case CodeUnavailable:
		return 501, true
	}
	return 0, false
}

// codeOfStatus is the first code with that status, else bad_request.
func codeOfStatus(status int) ErrorCode {
	switch status {
	case 401:
		return CodeUnauthorized
	case 403:
		return CodeForbidden
	case 404:
		return CodeNotFound
	case 409:
		return CodeConflict
	case 413:
		return CodeTooLarge
	case 429:
		return CodeRateLimited
	case 501:
		return CodeUnavailable
	}
	return CodeBadRequest
}

// Error is a refusal of the gateway, or of this library before it connects: a code of the API,
// its message, what the error's body adds, and the HTTP status (the code's, or the one the answer
// came with: a 503 without a known code is a bad_request with status 503). Match it with
// errors.As.
type Error struct {
	Code    ErrorCode
	Message string
	// Details is the error body's details, when it had any.
	Details json.RawMessage
	Status  int
}

func (e *Error) Error() string { return "briefkasten: " + string(e.Code) + ": " + e.Message }

// newError is an error with its code's status.
func newError(code ErrorCode, message string) *Error {
	status, _ := statusOf(code)
	return &Error{Code: code, Message: message, Status: status}
}

// apiErrorOf is the error an answer's body describes: `{ "error": { code, message, details } }`.
func apiErrorOf(status int, body []byte) *Error {
	var outer map[string]json.RawMessage
	var inner struct {
		Code    any             `json:"code"`
		Message any             `json:"message"`
		Details json.RawMessage `json:"details"`
	}
	if json.Unmarshal(body, &outer) == nil {
		// A body whose error is not an object leaves the fields empty.
		_ = json.Unmarshal(outer["error"], &inner)
	}
	code := codeOfStatus(status)
	if named, ok := inner.Code.(string); ok {
		if _, known := statusOf(ErrorCode(named)); known {
			code = ErrorCode(named)
		}
	}
	message, ok := inner.Message.(string)
	if !ok {
		message = "HTTP " + strconv.Itoa(status)
	}
	return &Error{Code: code, Message: message, Details: inner.Details, Status: status}
}

// AlreadyRunning is what [Idempotent] answers when another run holds the key. A handler that
// returns it is failed with a retryIn of the lock's remaining time (at least a second) and no
// error, so the duplicate waits instead of running twice.
type AlreadyRunning struct {
	Key string
	// Remaining is how long the other run's lock still holds.
	Remaining time.Duration
}

func (e *AlreadyRunning) Error() string { return e.Key + " is running elsewhere" }

// ReceiptFailure is a failure that says what its receipt reports, exactly: a handler that
// returns it is failed with Receipt as the receipt's error (trimmed to the protocol's limits).
type ReceiptFailure struct {
	Message string
	Receipt ReceiptError
}

func (e *ReceiptFailure) Error() string { return e.Message }
