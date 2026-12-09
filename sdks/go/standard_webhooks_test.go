package briefkasten_test

import (
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	briefkasten "github.com/mateffy/briefkasten/sdks/go"
)

// The Standard Webhooks vectors every briefkasten runtime and SDK is checked against:
// packages/briefkasten-conformance/vectors/standard-webhooks.json.
type webhookVectors struct {
	ToleranceSeconds int64 `json:"toleranceSeconds"`
	Sign             []struct {
		Title      string `json:"title"`
		Kind       string `json:"kind"`
		Secret     string `json:"secret"`
		SecretKey  string `json:"secretKey"`
		PublicKey  string `json:"publicKey"`
		EndpointID string `json:"endpointId"`
		ID         string `json:"id"`
		Timestamp  int64  `json:"timestamp"`
		Payload    string `json:"payload"`
		Signature  string `json:"signature"`
	} `json:"sign"`
	Verify []struct {
		Title      string            `json:"title"`
		Secrets    []string          `json:"secrets"`
		PublicKeys []string          `json:"publicKeys"`
		EndpointID string            `json:"endpointId"`
		Headers    map[string]string `json:"headers"`
		Payload    string            `json:"payload"`
		Now        int64             `json:"now"`
		Valid      bool              `json:"valid"`
		Error      string            `json:"error"`
	} `json:"verify"`
	Keys []struct {
		Title string `json:"title"`
		Key   string `json:"key"`
		Kind  string `json:"kind"`
		Valid bool   `json:"valid"`
	} `json:"keys"`
	EndpointIDs []struct {
		EndpointID string `json:"endpointId"`
		Valid      bool   `json:"valid"`
	} `json:"endpointIds"`
	Challenge []struct {
		Title      string `json:"title"`
		Secret     string `json:"secret"`
		PublicKey  string `json:"publicKey"`
		EndpointID string `json:"endpointId"`
		Challenge  string `json:"challenge"`
		Response   string `json:"response"`
	} `json:"challenge"`
	ChallengeChecks []struct {
		Title     string `json:"title"`
		Secret    string `json:"secret"`
		Challenge string `json:"challenge"`
		Header    string `json:"header"`
		Valid     bool   `json:"valid"`
	} `json:"challengeChecks"`
}

func loadWebhookVectors(t *testing.T) webhookVectors {
	data, err := os.ReadFile(filepath.Join(suiteDir(t), "vectors", "standard-webhooks.json"))
	if err != nil {
		t.Fatal(err)
	}
	var vectors webhookVectors
	if err := json.Unmarshal(data, &vectors); err != nil {
		t.Fatal(err)
	}
	return vectors
}

const (
	exampleSecret = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw"
	exampleKey    = "whsk_4uKPjji/dhB8w6GW3YYDnIMYvXcdHrvH6lidTr4Z+EY="
	examplePublic = "whpk_uWKK13PfwqyOgrqT0OrWKcS2uVD7e89+oUKnkoPjx7w="
)

func TestTheSignVectors(t *testing.T) {
	vectors := loadWebhookVectors(t)
	if time.Duration(vectors.ToleranceSeconds)*time.Second != briefkasten.WebhookTolerance {
		t.Errorf("the tolerance is %s, the vectors say %d s", briefkasten.WebhookTolerance, vectors.ToleranceSeconds)
	}
	for _, v := range vectors.Sign {
		t.Run(v.Title, func(t *testing.T) {
			var got string
			var err error
			if v.Kind == "symmetric" {
				got, err = briefkasten.SymmetricSignature(v.Secret, v.ID, v.Timestamp, []byte(v.Payload))
			} else {
				got, err = briefkasten.AsymmetricSignature(v.SecretKey, v.EndpointID, v.ID, v.Timestamp, []byte(v.Payload))
				seed, _ := briefkasten.SecretKeyBytes(v.SecretKey)
				public, _ := briefkasten.PublicKeyBytes(v.PublicKey)
				if !ed25519.NewKeyFromSeed(seed).Public().(ed25519.PublicKey).Equal(ed25519.PublicKey(public)) {
					t.Error("the public key is not the secret key's")
				}
				header := http.Header{}
				header.Set(briefkasten.HeaderWebhookID, v.ID)
				header.Set(briefkasten.HeaderWebhookTimestamp, "1674087231")
				header.Set(briefkasten.HeaderWebhookSignature, v.Signature)
				if _, err := briefkasten.VerifyWebhook(header, []byte(v.Payload), briefkasten.WebhookVerifying{
					PublicKeys: []string{v.PublicKey}, EndpointID: v.EndpointID, SkipTimestampCheck: true,
				}); err != nil {
					t.Errorf("the vector's signature does not verify: %v", err)
				}
			}
			if err != nil || got != v.Signature {
				t.Errorf("signed %q (%v), want %q", got, err, v.Signature)
			}
		})
	}
}

func TestTheVerifyVectors(t *testing.T) {
	for _, v := range loadWebhookVectors(t).Verify {
		t.Run(v.Title, func(t *testing.T) {
			header := http.Header{}
			for name, value := range v.Headers {
				header.Set(name, value)
			}
			verified, err := briefkasten.VerifyWebhook(header, []byte(v.Payload), briefkasten.WebhookVerifying{
				Secrets: v.Secrets, PublicKeys: v.PublicKeys, EndpointID: v.EndpointID, Now: time.Unix(v.Now, 0),
			})
			if v.Valid {
				if err != nil {
					t.Fatalf("refused: %v", err)
				}
				if verified.ID != v.Headers["webhook-id"] || verified.Timestamp <= 0 {
					t.Errorf("verified %+v", verified)
				}
				if (len(v.Secrets) > 0) != (verified.Secret != "") {
					t.Errorf("verified with the secret %q", verified.Secret)
				}
				return
			}
			var refusal briefkasten.WebhookError
			if !errors.As(err, &refusal) || string(refusal) != v.Error {
				t.Errorf("got %v, want %s", err, v.Error)
			}
		})
	}
}

func TestTheKeyVectors(t *testing.T) {
	read := map[string]func(string) ([]byte, bool){
		"whsec": briefkasten.SecretBytes,
		"whpk":  briefkasten.PublicKeyBytes,
		"whsk":  briefkasten.SecretKeyBytes,
	}
	for _, v := range loadWebhookVectors(t).Keys {
		if _, ok := read[v.Kind](v.Key); ok != v.Valid {
			t.Errorf("%s: read %v, want %v", v.Title, ok, v.Valid)
		}
	}
}

func TestTheEndpointIDVectors(t *testing.T) {
	for _, v := range loadWebhookVectors(t).EndpointIDs {
		if briefkasten.ValidEndpointID(v.EndpointID) != v.Valid {
			t.Errorf("%q: want %v", v.EndpointID, v.Valid)
		}
	}
}

func TestTheChallengeVectors(t *testing.T) {
	vectors := loadWebhookVectors(t)
	for _, v := range vectors.Challenge {
		key := briefkasten.EndpointKey{Secret: v.Secret, PublicKey: v.PublicKey, EndpointID: v.EndpointID}
		got, err := briefkasten.ChallengeResponse(key, v.Challenge)
		if err != nil || got != v.Response {
			t.Errorf("%s: %q (%v), want %q", v.Title, got, err, v.Response)
		}
		if !briefkasten.VerifyChallengeResponse([]briefkasten.EndpointKey{key}, v.Challenge, v.Response) {
			t.Errorf("%s: its response does not verify", v.Title)
		}
	}
	for _, v := range vectors.ChallengeChecks {
		keys := []briefkasten.EndpointKey{{Secret: v.Secret}}
		if briefkasten.VerifyChallengeResponse(keys, v.Challenge, v.Header) != v.Valid {
			t.Errorf("%s: want %v", v.Title, v.Valid)
		}
	}
}

func TestSigningRefusesWhatItCannotSignWith(t *testing.T) {
	if _, err := briefkasten.SymmetricSignature("whsec_", "msg_1", 1, nil); err == nil {
		t.Error("signed with an empty secret")
	}
	if _, err := briefkasten.AsymmetricSignature(exampleKey, "ep.1", "msg_1", 1, nil); err == nil {
		t.Error("signed for an endpoint id with a '.'")
	}
	if _, err := briefkasten.AsymmetricSignature(examplePublic, "ep_1", "msg_1", 1, nil); err == nil {
		t.Error("signed with a public key")
	}
}

func TestBase64IsReadPaddedOrNotAndNothingElse(t *testing.T) {
	unpadded := strings.TrimRight(examplePublic, "=")
	if _, ok := briefkasten.PublicKeyBytes(unpadded); !ok {
		t.Error("an unpadded key does not read")
	}
	for _, key := range []string{examplePublic + "==", "whpk_uWKK13PfwqyOgrqT0OrWKcS2\nuVD7e89+oUKnkoPjx7w="} {
		if _, ok := briefkasten.PublicKeyBytes(key); ok {
			t.Errorf("%q reads", key)
		}
	}
}

// signed is the headers of a delivery signed with exampleSecret at a time, its timestamp header
// written as given.
func signed(t *testing.T, timestamp string, at int64, payload string) http.Header {
	signature, err := briefkasten.SymmetricSignature(exampleSecret, "msg_1", at, []byte(payload))
	if err != nil {
		t.Fatal(err)
	}
	header := http.Header{}
	header.Set(briefkasten.HeaderWebhookID, "msg_1")
	header.Set(briefkasten.HeaderWebhookTimestamp, timestamp)
	header.Set(briefkasten.HeaderWebhookSignature, signature)
	return header
}

func TestVerifyingChecksTheClockAndTheTolerance(t *testing.T) {
	now := time.Now().Unix()
	fresh := signed(t, strconv.FormatInt(now, 10), now, "{}")
	if verified, err := briefkasten.VerifyWebhook(fresh, []byte("{}"), briefkasten.WebhookVerifying{Secrets: []string{exampleSecret}}); err != nil || verified.Secret != exampleSecret {
		t.Fatalf("a fresh delivery: %+v, %v", verified, err)
	}
	old := signed(t, "1000", 1000, "{}")
	_, err := briefkasten.VerifyWebhook(old, []byte("{}"), briefkasten.WebhookVerifying{Secrets: []string{exampleSecret}})
	if !errors.Is(err, briefkasten.ErrWebhookTooOld) || err.Error() != "briefkasten: webhook too_old" {
		t.Errorf("an old delivery: %v", err)
	}
	if _, err := briefkasten.VerifyWebhook(old, []byte("{}"), briefkasten.WebhookVerifying{Secrets: []string{exampleSecret}, SkipTimestampCheck: true}); err != nil {
		t.Errorf("an old delivery without the check: %v", err)
	}
	if _, err := briefkasten.VerifyWebhook(old, []byte("{}"), briefkasten.WebhookVerifying{
		Secrets: []string{exampleSecret}, Tolerance: 10 * time.Second, Now: time.Unix(1011, 0),
	}); !errors.Is(err, briefkasten.ErrWebhookTooOld) {
		t.Errorf("past a tolerance of 10 s: %v", err)
	}
}

func TestVerifyingRefusesWhatItCannotRead(t *testing.T) {
	header := signed(t, "99999999999999999999", 1, "{}")
	if _, err := briefkasten.VerifyWebhook(header, []byte("{}"), briefkasten.WebhookVerifying{Secrets: []string{exampleSecret}}); !errors.Is(err, briefkasten.ErrWebhookInvalidHeaders) {
		t.Errorf("a timestamp past int64: %v", err)
	}
	// Keys that do not read are skipped; v2a needs an endpoint id.
	v2a, err := briefkasten.AsymmetricSignature(exampleKey, "ep_1", "msg_1", 1000, []byte("{}"))
	if err != nil {
		t.Fatal(err)
	}
	header = http.Header{}
	header.Set(briefkasten.HeaderWebhookID, "msg_1")
	header.Set(briefkasten.HeaderWebhookTimestamp, "1000")
	header.Set(briefkasten.HeaderWebhookSignature, v2a)
	verifying := briefkasten.WebhookVerifying{
		Secrets: []string{"whsec_"}, PublicKeys: []string{"whpk_", examplePublic}, SkipTimestampCheck: true,
	}
	if _, err := briefkasten.VerifyWebhook(header, []byte("{}"), verifying); !errors.Is(err, briefkasten.ErrWebhookNoMatch) {
		t.Errorf("v2a without an endpoint id: %v", err)
	}
	verifying.EndpointID = "ep_1"
	if verified, err := briefkasten.VerifyWebhook(header, []byte("{}"), verifying); err != nil || verified.Secret != "" {
		t.Errorf("v2a with its endpoint id: %+v, %v", verified, err)
	}
}

func TestAChallengeNeedsAKeyThatReads(t *testing.T) {
	for _, key := range []briefkasten.EndpointKey{{}, {PublicKey: examplePublic}, {PublicKey: examplePublic, EndpointID: "ep.1"}} {
		if _, err := briefkasten.ChallengeResponse(key, "challenge"); err == nil {
			t.Errorf("%+v answers", key)
		}
	}
	response, _ := briefkasten.ChallengeResponse(briefkasten.EndpointKey{Secret: exampleSecret}, "challenge")
	keys := []briefkasten.EndpointKey{{Secret: "whsec_"}, {Secret: exampleSecret}}
	if !briefkasten.VerifyChallengeResponse(keys, "challenge", response) {
		t.Error("a key that does not read hides the one that does")
	}
}
