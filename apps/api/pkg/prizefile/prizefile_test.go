package prizefile

import (
	"context"
	"encoding/hex"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/crypto"
)

// AWS's published Signature Version 4 example "PUT Object" (Amazon S3 API
// Reference, "Examples: Signature calculations in AWS Signature Version 4").
func TestSignMatchesTheAWSPutObjectExample(t *testing.T) {
	body := []byte("Welcome to Amazon S3.")
	request, _ := http.NewRequest(http.MethodPut, "https://examplebucket.s3.amazonaws.com/test$file.text", nil)
	request.Header.Set("Date", "Fri, 24 May 2013 00:00:00 GMT")
	request.Header.Set("X-Amz-Storage-Class", "REDUCED_REDUNDANCY")
	sign(request, body, "AKIAIOSFODNN7EXAMPLE", "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", "us-east-1",
		time.Date(2013, 5, 24, 0, 0, 0, 0, time.UTC))
	want := "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, " +
		"SignedHeaders=date;host;x-amz-content-sha256;x-amz-date;x-amz-storage-class, " +
		"Signature=98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd"
	if got := request.Header.Get("Authorization"); got != want {
		t.Fatalf("authorization\n got %s\nwant %s", got, want)
	}
	if got := request.Header.Get("X-Amz-Content-Sha256"); got != "44ce7dd67c959e0d3524ffac1771dfbba87d2b6b4b4e99e42034a8b803f8b072" {
		t.Fatalf("payload hash %s", got)
	}
}

func testFile() File {
	return File{
		Version: Version, Chain: "eip155:31337", DeploymentID: "lfd1_ab", League: "uuid", Reference: "7", Kind: KindPrize, Root: "0xab", Total: "30",
		Entries: []Entry{{Index: 0, Account: "0xA", Amount: "20"}, {Index: 1, Account: "0xB", Amount: "10"}},
	}
}

func TestEncodeIsStableAndChecksTheList(t *testing.T) {
	first, hash, err := Encode(testFile())
	if err != nil {
		t.Fatal(err)
	}
	second, again, _ := Encode(testFile())
	if string(first) != string(second) || hash != again {
		t.Fatal("encoding is not stable")
	}
	bad := testFile()
	bad.Total = "31"
	if _, _, err := Encode(bad); err == nil {
		t.Fatal("a wrong total was accepted")
	}
	bad = testFile()
	bad.Entries[1].Index = 5
	if _, _, err := Encode(bad); err == nil {
		t.Fatal("an out-of-order index was accepted")
	}
	empty := File{Version: Version, Chain: "eip155:1", DeploymentID: "lfd1_ab", League: "uuid", Reference: "1", Kind: KindRefund, Total: "0"}
	if _, _, err := Encode(empty); err != nil {
		t.Fatalf("an empty list was refused: %v", err)
	}
}

func TestKeyNamesChainReferenceLeagueAndKind(t *testing.T) {
	header := Header{Chain: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", DeploymentID: "lfd1_ab", League: "0b5c", Reference: "9xQe", Kind: KindRefund}
	if got := Key(header); got != "settlements/solana-5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp/9xQe/0b5c/refund.json" {
		t.Fatalf("key %s", got)
	}
}

func TestDirectoryPutGetList(t *testing.T) {
	store := Directory{Root: t.TempDir()}
	ctx := context.Background()
	if keys, err := store.List(ctx, Prefix); err != nil || len(keys) != 0 {
		t.Fatalf("an empty store listed %v, %v", keys, err)
	}
	for _, key := range []string{"settlements/b/prize.json", "settlements/a/refund.json", "other/x.json"} {
		if err := store.Put(ctx, key, []byte(key)); err != nil {
			t.Fatal(err)
		}
	}
	keys, err := store.List(ctx, Prefix)
	if err != nil || strings.Join(keys, ",") != "settlements/a/refund.json,settlements/b/prize.json" {
		t.Fatalf("list = %v, %v", keys, err)
	}
	if data, err := store.Get(ctx, keys[0]); err != nil || string(data) != keys[0] {
		t.Fatalf("get = %q, %v", data, err)
	}
	if _, err := os.Stat(filepath.Join(store.Root, "settlements", "a", "refund.json")); err != nil {
		t.Fatal(err)
	}
}

func TestR2PutGetList(t *testing.T) {
	objects := map[string][]byte{}
	var auths []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auths = append(auths, r.Header.Get("Authorization"))
		key := strings.TrimPrefix(r.URL.Path, "/bucket/")
		switch {
		case r.Method == http.MethodPut:
			body, _ := io.ReadAll(r.Body)
			objects[key] = body
		case r.URL.Path == "/bucket" && r.URL.Query().Get("list-type") == "2":
			// Two pages, so the client follows the continuation token.
			if r.URL.Query().Get("continuation-token") == "" {
				fmt.Fprint(w, `<ListBucketResult><Contents><Key>settlements/b.json</Key></Contents><IsTruncated>true</IsTruncated><NextContinuationToken>t/1</NextContinuationToken></ListBucketResult>`)
				return
			}
			fmt.Fprint(w, `<ListBucketResult><Contents><Key>settlements/a.json</Key></Contents><IsTruncated>false</IsTruncated></ListBucketResult>`)
		case objects[key] != nil:
			_, _ = w.Write(objects[key])
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	store := R2{Endpoint: server.URL, Bucket: "bucket", AccessKeyID: "id", SecretAccessKey: "secret"}
	ctx := context.Background()
	if err := store.Put(ctx, "settlements/a.json", []byte("file")); err != nil {
		t.Fatal(err)
	}
	if data, err := store.Get(ctx, "settlements/a.json"); err != nil || string(data) != "file" {
		t.Fatalf("get = %q, %v", data, err)
	}
	if _, err := store.Get(ctx, "settlements/missing.json"); err == nil {
		t.Fatal("a 404 was treated as success")
	}
	keys, err := store.List(ctx, Prefix)
	if err != nil || strings.Join(keys, ",") != "settlements/a.json,settlements/b.json" {
		t.Fatalf("list = %v, %v", keys, err)
	}
	for _, auth := range auths {
		if !strings.HasPrefix(auth, "AWS4-HMAC-SHA256 Credential=id/") || !strings.Contains(auth, "/auto/s3/aws4_request") {
			t.Fatalf("unsigned request: %s", auth)
		}
	}
}

func TestParseRebuildsTheListAndRefusesAnEdit(t *testing.T) {
	header := Header{Chain: "eip155:31337", DeploymentID: "lfd1_ab", League: "uuid", Reference: "7", Kind: KindPrize}
	address := "0x70997970c51812dc3a010c7d01b50e0d17dc79c8"
	account, err := AccountOf(header.Chain, address)
	if err != nil {
		t.Fatal(err)
	}
	built, err := Build(header, []Row{{Account: account, Text: address, Amount: big.NewInt(5)}})
	if err != nil {
		t.Fatal(err)
	}
	file, parsed, err := Parse(built.Data)
	if err != nil || file.Header() != header || parsed.Root != built.Root || parsed.ListHash != built.ListHash {
		t.Fatalf("parse = %+v, %v", file, err)
	}
	edited := strings.Replace(string(built.Data), `"amount":"5"`, `"amount":"6"`, 1)
	if _, _, err := Parse([]byte(edited)); err == nil {
		t.Fatal("an edited amount was accepted")
	}
	if _, err := AccountOf("solana:x", address); err == nil {
		t.Fatal("an EVM address was accepted on Solana")
	}
}

func TestBuildMatchesTheSharedVector(t *testing.T) {
	var rows []Row
	for i, amount := range []int64{100, 200, 300} {
		var account [32]byte
		for j := range account {
			account[j] = byte(0x11 * (i + 1))
		}
		rows = append(rows, Row{Account: account, Text: "account", Amount: big.NewInt(amount)})
	}
	built, err := Build(Header{Chain: "eip155:1", DeploymentID: "lfd1_ab", League: "league", Reference: "1", Kind: KindPrize}, rows)
	if err != nil {
		t.Fatal(err)
	}
	if hex.EncodeToString(built.Root[:]) != "c1b750e8fd7c63916a7ade788282f90178a1676235dc057185b6eb45aa15c7b8" || built.Total.Int64() != 600 {
		t.Fatalf("root = %x, total = %s", built.Root, built.Total)
	}
	if built.ListHash != crypto.Keccak256Hash(built.Data) {
		t.Fatal("the list hash is not the file's keccak256")
	}
}
