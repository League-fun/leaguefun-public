package errtrack

import (
	"bytes"
	"errors"
	"log/slog"
	"strings"
	"testing"
)

func TestRedactingWriterRemovesRegisteredURLsFromJSONLogs(t *testing.T) {
	resetSecretsForTest()
	t.Cleanup(resetSecretsForTest)
	endpoint := "https://rpc.example/v1/?api-key=KEY-4f9c2d81&network=base"
	RegisterSecrets(endpoint)
	var sink bytes.Buffer
	logger := slog.New(slog.NewJSONHandler(RedactingWriter(&sink), nil))
	logger.Error("read failed", "err", errors.New(`Post "`+endpoint+`": dial tcp: refused`))
	if strings.Contains(sink.String(), "KEY-4f9c2d81") || !strings.Contains(sink.String(), "[REDACTED]") {
		t.Fatalf("log line = %s", sink.String())
	}
	if got := RedactRegistered("plain " + endpoint); strings.Contains(got, "KEY-4f9c2d81") {
		t.Fatalf("plain rendering = %s", got)
	}
}
