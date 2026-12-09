package briefkasten

// Standard Webhooks (https://www.standardwebhooks.com, the spec at
// https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md): what
// a briefkasten gateway signs a push delivery to your app with, and what you verify it with here.
//
//   - The headers: webhook-id (the same on every attempt), webhook-timestamp (unix seconds) and
//     webhook-signature, a space-separated list of signatures, so a key can be rotated without a
//     gap: the delivery is signed with every active key.
//   - Symmetric (v1): HMAC-SHA256 over "<id>.<timestamp>.<payload>", keyed with the bytes after
//     whsec_, base64.
//   - Asymmetric (v2a): Ed25519 over the SHA-256 of "<endpoint id>.<id>.<timestamp>.<payload>",
//     verified with the whpk_ public key and the endpoint id the producer shared. v1a (Ed25519 over
//     the content itself, no endpoint id) is what the spec defined before: it is verified, never
//     produced.
//   - The timestamp must be within five minutes of now, either way; the id is the idempotency key.
//   - Endpoint verification (the spec's extension): a webhook-challenge is answered with
//     webhook-challenge-response, an HMAC with a key derived from the endpoint's key.

import (
	"crypto/ed25519"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"
)

// The Standard Webhooks headers.
const (
	HeaderWebhookID                = "webhook-id"
	HeaderWebhookTimestamp         = "webhook-timestamp"
	HeaderWebhookSignature         = "webhook-signature"
	HeaderWebhookChallenge         = "webhook-challenge"
	HeaderWebhookChallengeResponse = "webhook-challenge-response"
)

// WebhookTolerance is how far a delivery's timestamp may be from now, either way, by default.
const WebhookTolerance = 300 * time.Second

const (
	ed25519Bytes  = 32
	minWhsecBytes = 24
	secretPrefix  = "whsec_"
	publicPrefix  = "whpk_"
	signingPrefix = "whsk_"
	wevLabel      = "wev-v1"
)

// WebhookError is why a delivery does not verify. Match it with errors.Is against the values
// below; its text is the spec's name for it.
type WebhookError string

func (e WebhookError) Error() string { return "briefkasten: webhook " + string(e) }

// Why a delivery does not verify.
const (
	// ErrWebhookMissingHeaders: a header is missing or empty.
	ErrWebhookMissingHeaders WebhookError = "missing_headers"
	// ErrWebhookInvalidHeaders: webhook-timestamp is not an integer.
	ErrWebhookInvalidHeaders WebhookError = "invalid_headers"
	// ErrWebhookNoMatch: no signature verifies with any key.
	ErrWebhookNoMatch WebhookError = "no_match"
	// ErrWebhookTooOld: the timestamp is further in the past than the tolerance.
	ErrWebhookTooOld WebhookError = "too_old"
	// ErrWebhookTooNew: the timestamp is further in the future than the tolerance.
	ErrWebhookTooNew WebhookError = "too_new"
)

// decodeBase64 reads standard base64, padded or not; false when the text is not written in it.
func decodeBase64(text string) ([]byte, bool) {
	trimmed := strings.TrimRight(text, "=")
	if len(text)-len(trimmed) > 2 || strings.ContainsAny(trimmed, "\r\n") {
		return nil, false
	}
	bytes, err := base64.RawStdEncoding.DecodeString(trimmed)
	return bytes, err == nil
}

// SecretBytes is the key of a symmetric secret (whsec_ optional, base64 of at least 24 bytes);
// false when it is not one.
func SecretBytes(secret string) ([]byte, bool) {
	key, ok := decodeBase64(strings.TrimPrefix(secret, secretPrefix))
	if !ok || len(key) < minWhsecBytes {
		return nil, false
	}
	return key, true
}

// prefixedKey is the 32 bytes of a key written with its prefix; false when it is not one.
func prefixedKey(key, prefix string) ([]byte, bool) {
	encoded, found := strings.CutPrefix(key, prefix)
	if !found {
		return nil, false
	}
	bytes, ok := decodeBase64(encoded)
	if !ok || len(bytes) != ed25519Bytes {
		return nil, false
	}
	return bytes, true
}

// PublicKeyBytes is the 32 bytes of a whpk_ public key (the prefix required); false when it is
// not one.
func PublicKeyBytes(publicKey string) ([]byte, bool) {
	return prefixedKey(publicKey, publicPrefix)
}

// SecretKeyBytes is the 32-byte seed of a whsk_ secret key (the prefix required); false when it
// is not one.
func SecretKeyBytes(secretKey string) ([]byte, bool) {
	return prefixedKey(secretKey, signingPrefix)
}

// ValidEndpointID is whether an endpoint id can be signed for: not empty, and without a ".".
func ValidEndpointID(endpointID string) bool {
	return endpointID != "" && !strings.Contains(endpointID, ".")
}

// signedContent is what a signature covers: "[<endpoint id>.]<id>.<timestamp>.<payload>".
func signedContent(endpointID, id string, timestamp int64, payload []byte) []byte {
	head := id + "." + strconv.FormatInt(timestamp, 10) + "."
	if endpointID != "" {
		head = endpointID + "." + head
	}
	return append([]byte(head), payload...)
}

func hmacSHA256(key, message []byte) []byte {
	mac := hmac.New(sha256.New, key)
	mac.Write(message)
	return mac.Sum(nil)
}

// SymmetricSignature is a v1 signature, "v1,<base64>", with a whsec_ secret.
func SymmetricSignature(secret, id string, timestamp int64, payload []byte) (string, error) {
	key, ok := SecretBytes(secret)
	if !ok {
		return "", errors.New("briefkasten: not a Standard Webhooks secret (whsec_ and at least 24 bytes, base64)")
	}
	return "v1," + base64.StdEncoding.EncodeToString(hmacSHA256(key, signedContent("", id, timestamp, payload))), nil
}

// AsymmetricSignature is a v2a signature, "v2a,<base64>", with a whsk_ secret key, for one
// endpoint.
func AsymmetricSignature(secretKey, endpointID, id string, timestamp int64, payload []byte) (string, error) {
	if !ValidEndpointID(endpointID) {
		return "", errors.New("briefkasten: an endpoint id must not be empty, nor hold a '.'")
	}
	seed, ok := SecretKeyBytes(secretKey)
	if !ok {
		return "", errors.New("briefkasten: not a Standard Webhooks secret key (whsk_ and 32 bytes, base64)")
	}
	digest := sha256.Sum256(signedContent(endpointID, id, timestamp, payload))
	signature := ed25519.Sign(ed25519.NewKeyFromSeed(seed), digest[:])
	return "v2a," + base64.StdEncoding.EncodeToString(signature), nil
}

// WebhookVerifying is what a delivery is verified with.
type WebhookVerifying struct {
	// Secrets are whsec_ secrets (the prefix optional): a v1 signature by any of them verifies.
	Secrets []string
	// PublicKeys are trusted whpk_ public keys: a v2a (or v1a) signature by any of them verifies.
	PublicKeys []string
	// EndpointID is the endpoint id the producer shared with the public key: v2a signs it too.
	EndpointID string
	// Tolerance is how far the timestamp may be from now, either way (zero: WebhookTolerance).
	Tolerance time.Duration
	// SkipTimestampCheck checks no tolerance at all.
	SkipTimestampCheck bool
	// Now is the time to check the timestamp against (zero: the clock).
	Now time.Time
}

// VerifiedWebhook is a delivery that verified.
type VerifiedWebhook struct {
	// ID is the delivery's webhook-id, its idempotency key.
	ID string
	// Timestamp is when it was sent, unix seconds.
	Timestamp int64
	// Secret is the secret that verified it; empty for a public key.
	Secret string
}

// signaturesOf is the signatures of a header under one version: entries without a comma, and
// those under another version, are skipped.
func signaturesOf(header, version string) []string {
	var out []string
	for _, entry := range strings.Split(header, " ") {
		if value, found := strings.CutPrefix(entry, version+","); found {
			out = append(out, value)
		}
	}
	return out
}

// verifiesAsymmetric is whether a v2a (or v1a) signature verifies with one of the public keys.
func verifiesAsymmetric(verifying WebhookVerifying, id string, timestamp int64, signature string, payload []byte) bool {
	type candidate struct{ value, signed []byte }
	var candidates []candidate
	add := func(version string, signed []byte) {
		for _, value := range signaturesOf(signature, version) {
			if bytes, ok := decodeBase64(value); ok {
				candidates = append(candidates, candidate{bytes, signed})
			}
		}
	}
	if ValidEndpointID(verifying.EndpointID) {
		digest := sha256.Sum256(signedContent(verifying.EndpointID, id, timestamp, payload))
		add("v2a", digest[:])
	}
	add("v1a", signedContent("", id, timestamp, payload))
	for _, text := range verifying.PublicKeys {
		key, ok := PublicKeyBytes(text)
		if !ok {
			continue
		}
		for _, c := range candidates {
			if ed25519.Verify(key, c.signed, c.value) {
				return true
			}
		}
	}
	return false
}

// VerifyWebhook verifies a Standard Webhooks delivery: its headers, and the raw body exactly as
// it came (never JSON parsed and written again). The headers are checked, then the timestamp,
// then every signature against every key, in constant time for v1. Its error is a WebhookError.
//
//	body, _ := io.ReadAll(r.Body)
//	verified, err := briefkasten.VerifyWebhook(r.Header, body, briefkasten.WebhookVerifying{
//		Secrets: []string{os.Getenv("BRIEFKASTEN_ENDPOINT_SECRET")},
//	})
//	if err != nil {
//		http.Error(w, err.Error(), http.StatusUnauthorized)
//		return
//	}
func VerifyWebhook(header http.Header, payload []byte, verifying WebhookVerifying) (VerifiedWebhook, error) {
	id := header.Get(HeaderWebhookID)
	stamp := header.Get(HeaderWebhookTimestamp)
	signature := header.Get(HeaderWebhookSignature)
	if id == "" || stamp == "" || signature == "" {
		return VerifiedWebhook{}, ErrWebhookMissingHeaders
	}
	if strings.Trim(stamp, "0123456789") != "" {
		return VerifiedWebhook{}, ErrWebhookInvalidHeaders
	}
	timestamp, err := strconv.ParseInt(stamp, 10, 64)
	if err != nil {
		return VerifiedWebhook{}, ErrWebhookInvalidHeaders
	}
	if !verifying.SkipTimestampCheck {
		tolerance := int64(verifying.Tolerance / time.Second)
		if verifying.Tolerance == 0 {
			tolerance = int64(WebhookTolerance / time.Second)
		}
		now := verifying.Now
		if now.IsZero() {
			now = time.Now()
		}
		if now.Unix()-timestamp > tolerance {
			return VerifiedWebhook{}, ErrWebhookTooOld
		}
		if timestamp-now.Unix() > tolerance {
			return VerifiedWebhook{}, ErrWebhookTooNew
		}
	}
	given := signaturesOf(signature, "v1")
	for _, secret := range verifying.Secrets {
		key, ok := SecretBytes(secret)
		if !ok {
			continue
		}
		expected := []byte(base64.StdEncoding.EncodeToString(hmacSHA256(key, signedContent("", id, timestamp, payload))))
		// Every signature is compared, none skipped, so the time says nothing about which matched.
		found := 0
		for _, value := range given {
			found |= subtle.ConstantTimeCompare(expected, []byte(value))
		}
		if found == 1 {
			return VerifiedWebhook{ID: id, Timestamp: timestamp, Secret: secret}, nil
		}
	}
	if verifiesAsymmetric(verifying, id, timestamp, signature, payload) {
		return VerifiedWebhook{ID: id, Timestamp: timestamp}, nil
	}
	return VerifiedWebhook{}, ErrWebhookNoMatch
}

// EndpointKey is an endpoint's key for endpoint verification: its Secret, or its PublicKey and
// EndpointID.
type EndpointKey struct {
	// Secret is the endpoint's whsec_ secret; when set, the other two are not read.
	Secret string
	// PublicKey is the endpoint's whpk_ public key, with the EndpointID it signs for.
	PublicKey  string
	EndpointID string
}

// read is the key bytes and the signature version of an endpoint key; false when it does not read.
func (key EndpointKey) read() ([]byte, string, bool) {
	if key.Secret != "" {
		bytes, ok := SecretBytes(key.Secret)
		return bytes, "v1", ok
	}
	bytes, ok := PublicKeyBytes(key.PublicKey)
	if !ok || !ValidEndpointID(key.EndpointID) {
		return nil, "", false
	}
	return append(bytes, "."+key.EndpointID...), "v2a", true
}

// ChallengeResponse is the answer to an endpoint verification challenge: the
// webhook-challenge-response header for a webhook-challenge,
// "<version>,base64(HMAC(HMAC(key, "wev-v1"), challenge))".
func ChallengeResponse(key EndpointKey, challenge string) (string, error) {
	bytes, version, ok := key.read()
	if !ok {
		return "", errors.New("briefkasten: not a Standard Webhooks key (a whsec_ secret, or a whpk_ public key and an endpoint id)")
	}
	verification := hmacSHA256(bytes, []byte(wevLabel))
	return version + "," + base64.StdEncoding.EncodeToString(hmacSHA256(verification, []byte(challenge))), nil
}

// VerifyChallengeResponse is whether a webhook-challenge-response header answers a challenge with
// one of the endpoint's keys: the whole header, compared in constant time.
func VerifyChallengeResponse(keys []EndpointKey, challenge, header string) bool {
	matched := 0
	for _, key := range keys {
		if expected, err := ChallengeResponse(key, challenge); err == nil {
			matched |= subtle.ConstantTimeCompare([]byte(expected), []byte(header))
		}
	}
	return matched == 1
}
