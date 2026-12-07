package briefkasten

import (
	"bufio"
	"context"
	"io"
	"strings"
)

// sse is one connection over SSE: it opens the stream, reads its frames and hands each item to
// yield. It answers whether yield stopped it, or the final refusal that ends the stream.
func (s *stream) sse(ctx context.Context, yield func(item) bool) (bool, error) {
	response, err := s.http.Do(s.request(ctx))
	if err != nil {
		if ctx.Err() == nil {
			s.onError(err)
		}
		return false, nil
	}
	defer response.Body.Close()
	if !ok(response) {
		refusal := refusalOf(response)
		if final(response.StatusCode, refusal) {
			return false, refusal
		}
		s.onError(refusal)
		return false, nil
	}
	s.wait = s.delay
	s.onOpen()
	posting := false
	if s.instance != "" {
		posting = true
		s.onSender(s.post(ctx, s.instance))
	}
	defer func() {
		if posting {
			s.onSender(nil)
		}
	}()
	return !readSse(response.Body, func(it item) bool {
		if it.kind == itemHello && !posting && s.receipts {
			posting = true
			s.onSender(s.post(ctx, it.hello.Instance))
		}
		return yield(it)
	}), nil
}

// readSse reads SSE frames until the body ends (true) or yield answers false (false). Comments
// and unreadable frames are skipped; data lines are joined with a line break.
func readSse(body io.Reader, yield func(item) bool) bool {
	reader := bufio.NewReader(body)
	var frame []string
	for {
		line, err := reader.ReadString('\n')
		if err != nil {
			// A frame cut off by the end of the body is not one.
			return true
		}
		line = strings.TrimSuffix(strings.TrimSuffix(line, "\n"), "\r")
		if line != "" {
			frame = append(frame, line)
			continue
		}
		it, readable := decodeSseFrame(frame)
		frame = nil
		if readable && !yield(it) {
			return false
		}
	}
}
