package prizefile

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/xml"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"time"
)

// R2 keeps files in a Cloudflare R2 bucket through its S3 API.
type R2 struct {
	// Endpoint is https://<account id>.r2.cloudflarestorage.com.
	Endpoint        string
	Bucket          string
	AccessKeyID     string
	SecretAccessKey string
	Client          *http.Client
	now             func() time.Time
}

func (r R2) Put(ctx context.Context, key string, data []byte) error {
	_, err := r.do(ctx, http.MethodPut, "/"+key, "", data)
	return err
}

func (r R2) Get(ctx context.Context, key string) ([]byte, error) {
	return r.do(ctx, http.MethodGet, "/"+key, "", nil)
}

// listPage is the part of a ListObjectsV2 answer the client reads.
type listPage struct {
	Contents []struct {
		Key string `xml:"Key"`
	} `xml:"Contents"`
	IsTruncated           bool   `xml:"IsTruncated"`
	NextContinuationToken string `xml:"NextContinuationToken"`
}

func (r R2) List(ctx context.Context, prefix string) ([]string, error) {
	var keys []string
	token := ""
	for {
		// The canonical query lists its parameters in name order.
		query := "list-type=2&prefix=" + awsEscape(prefix, false)
		if token != "" {
			query = "continuation-token=" + awsEscape(token, false) + "&" + query
		}
		body, err := r.do(ctx, http.MethodGet, "", query, nil)
		if err != nil {
			return nil, err
		}
		var page listPage
		if err := xml.Unmarshal(body, &page); err != nil {
			return nil, fmt.Errorf("prizefile: R2 list: %w", err)
		}
		for _, object := range page.Contents {
			keys = append(keys, object.Key)
		}
		if !page.IsTruncated || page.NextContinuationToken == "" {
			sort.Strings(keys)
			return keys, nil
		}
		token = page.NextContinuationToken
	}
}

func (r R2) do(ctx context.Context, method, path, query string, data []byte) ([]byte, error) {
	endpoint, err := url.Parse(r.Endpoint)
	if err != nil || endpoint.Host == "" {
		return nil, fmt.Errorf("prizefile: bad R2 endpoint %q", r.Endpoint)
	}
	target := *endpoint
	target.Path = "/" + r.Bucket + path
	target.RawQuery = query
	request, err := http.NewRequestWithContext(ctx, method, target.String(), bytes.NewReader(data))
	if err != nil {
		return nil, err
	}
	if data != nil {
		request.Header.Set("Content-Type", "application/json")
	}
	now := time.Now
	if r.now != nil {
		now = r.now
	}
	sign(request, data, r.AccessKeyID, r.SecretAccessKey, "auto", now().UTC())
	client := r.Client
	if client == nil {
		client = &http.Client{Timeout: 30 * time.Second}
	}
	response, err := client.Do(request)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	body, err := io.ReadAll(io.LimitReader(response.Body, maxObjectBytes))
	if err != nil {
		return nil, err
	}
	if response.StatusCode/100 != 2 {
		return nil, fmt.Errorf("prizefile: R2 %s %s: %s: %.512s", method, path, response.Status, body)
	}
	return body, nil
}

// maxObjectBytes bounds one read: a list of a million leaves is under 100 MB.
const maxObjectBytes = 256 << 20

// sign adds an AWS Signature Version 4 for the s3 service. It signs Host,
// every x-amz-* header, and any other header already on the request.
func sign(request *http.Request, payload []byte, accessKey, secretKey, region string, at time.Time) {
	payloadHash := sha256Hex(payload)
	stamp := at.Format("20060102T150405Z")
	day := at.Format("20060102")
	request.Header.Set("X-Amz-Date", stamp)
	request.Header.Set("X-Amz-Content-Sha256", payloadHash)

	headers := map[string]string{"host": request.URL.Host}
	for name, values := range request.Header {
		headers[strings.ToLower(name)] = strings.TrimSpace(strings.Join(values, ","))
	}
	names := make([]string, 0, len(headers))
	for name := range headers {
		names = append(names, name)
	}
	sort.Strings(names)
	var canonicalHeaders strings.Builder
	for _, name := range names {
		canonicalHeaders.WriteString(name + ":" + headers[name] + "\n")
	}
	signedHeaders := strings.Join(names, ";")

	canonicalRequest := strings.Join([]string{
		request.Method,
		awsEscapePath(request.URL.Path),
		request.URL.RawQuery,
		canonicalHeaders.String(),
		signedHeaders,
		payloadHash,
	}, "\n")
	scope := day + "/" + region + "/s3/aws4_request"
	toSign := "AWS4-HMAC-SHA256\n" + stamp + "\n" + scope + "\n" + sha256Hex([]byte(canonicalRequest))

	key := hmacSHA256([]byte("AWS4"+secretKey), day)
	key = hmacSHA256(key, region)
	key = hmacSHA256(key, "s3")
	key = hmacSHA256(key, "aws4_request")
	signature := hex.EncodeToString(hmacSHA256(key, toSign))

	request.Header.Set("Authorization", "AWS4-HMAC-SHA256 Credential="+accessKey+"/"+scope+
		", SignedHeaders="+signedHeaders+", Signature="+signature)
}

// awsEscapePath encodes every byte but the unreserved set and '/', as S3's
// canonical URI requires; Go's EscapedPath leaves characters such as '$'.
func awsEscapePath(path string) string { return awsEscape(path, true) }

// awsEscape encodes every byte but the unreserved set, and '/' when keepSlash.
func awsEscape(value string, keepSlash bool) string {
	var out strings.Builder
	for i := 0; i < len(value); i++ {
		c := value[i]
		switch {
		case c >= 'A' && c <= 'Z', c >= 'a' && c <= 'z', c >= '0' && c <= '9',
			c == '-', c == '_', c == '.', c == '~', c == '/' && keepSlash:
			out.WriteByte(c)
		default:
			fmt.Fprintf(&out, "%%%02X", c)
		}
	}
	return out.String()
}

func sha256Hex(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func hmacSHA256(key []byte, data string) []byte {
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte(data))
	return mac.Sum(nil)
}
