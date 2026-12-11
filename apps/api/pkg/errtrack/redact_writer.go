package errtrack

import (
	"encoding/json"
	"io"
	"strings"
)

// RedactRegistered replaces every registered secret in s, in its plain form and
// in the escaped form a JSON log line gives it. Unlike ScrubString it applies no
// pattern rules, so a log line keeps its content apart from the credentials.
func RedactRegistered(s string) string {
	secretsMu.RLock()
	defer secretsMu.RUnlock()
	for _, v := range secrets {
		s = strings.ReplaceAll(s, v, "[REDACTED]")
		if encoded, err := json.Marshal(v); err == nil {
			if escaped := string(encoded[1 : len(encoded)-1]); escaped != v {
				s = strings.ReplaceAll(s, escaped, "[REDACTED]")
			}
		}
	}
	return s
}

// RedactingWriter wraps a log destination so a registered secret never reaches
// it. A client library error can print a configured RPC URL, and a provider URL
// carries its API key.
func RedactingWriter(next io.Writer) io.Writer { return redactingWriter{next} }

type redactingWriter struct{ next io.Writer }

func (w redactingWriter) Write(p []byte) (int, error) {
	if _, err := io.WriteString(w.next, RedactRegistered(string(p))); err != nil {
		return 0, err
	}
	return len(p), nil
}
