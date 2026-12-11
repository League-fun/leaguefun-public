package gateway

import (
	"bytes"
	"fmt"
	"reflect"
	"strings"
	"testing"
)

// descriptorMismatch compares two ordered name lists and returns "" when they
// match exactly (same length, same order, same values), or a human-readable
// diff otherwise.
//
// The comparison lives in a helper rather than inline in the drift test so the
// detection logic itself can be covered by permanent negative cases
// (TestDescriptorMismatch_DetectsDrift). A one-off manual mutation would prove
// the assertion once and then rot; these cases keep proving it on every run.
func descriptorMismatch(descNames []string, jsonTags []string) string {
	if len(descNames) != len(jsonTags) {
		return fmt.Sprintf("length mismatch: descriptor has %d entries %v, SignedVoucher has %d json tags %v",
			len(descNames), descNames, len(jsonTags), jsonTags)
	}
	var diffs []string
	for i := range descNames {
		if descNames[i] != jsonTags[i] {
			diffs = append(diffs, fmt.Sprintf("  position %d: descriptor %q != json tag %q", i, descNames[i], jsonTags[i]))
		}
	}
	if len(diffs) == 0 {
		return ""
	}
	return "ordered name mismatch:\n" + strings.Join(diffs, "\n")
}

// signedVoucherJSONTags walks SignedVoucher by reflection and returns its json
// tag names in declaration order. Reflection (rather than a hand-written list)
// is what binds this test to the struct: adding, renaming, removing or moving a
// field changes this slice automatically.
func signedVoucherJSONTags() []string {
	t := reflect.TypeOf(SignedVoucher{})
	tags := make([]string, 0, t.NumField())
	for i := 0; i < t.NumField(); i++ {
		tag := t.Field(i).Tag.Get("json")
		if tag == "" || tag == "-" {
			continue
		}
		// Strip ",omitempty" and friends defensively — none are present today,
		// but a future addition must not silently read as a different name.
		if comma := strings.Index(tag, ","); comma >= 0 {
			tag = tag[:comma]
		}
		tags = append(tags, tag)
	}
	return tags
}

// voucherFieldNames returns VoucherFields' Name values in descriptor order.
func voucherFieldNames() []string {
	names := make([]string, len(VoucherFields))
	for i, f := range VoucherFields {
		names[i] = f.Name
	}
	return names
}

// dropTag removes EVERY occurrence of name from tags (json tags are unique
// today, so first-vs-all is moot — but this file's value is that its comments
// can be trusted about what it does).
func dropTag(tags []string, name string) []string {
	out := make([]string, 0, len(tags))
	for _, t := range tags {
		if t == name {
			continue
		}
		out = append(out, t)
	}
	return out
}

// TestVoucherFields_MatchSignedVoucherJSONTags is the anti-drift binding: the
// public descriptor served by GET /gateway/config must equal SignedVoucher's
// json tags, in declaration order, minus the diagnostic-only "digest".
//
// If this fails, the backend is ADVERTISING a tuple layout it does not actually
// sign — a frontend encoding from the descriptor would build calldata the
// contract rejects. Fix it by updating gateway.VoucherFields (and, if the
// signing shape really changed, Types["Voucher"] in sign() plus
// contractVoucherTypeString) — never by loosening this test.
func TestVoucherFields_MatchSignedVoucherJSONTags(t *testing.T) {
	tags := dropTag(signedVoucherJSONTags(), "digest")

	if diff := descriptorMismatch(voucherFieldNames(), tags); diff != "" {
		t.Fatalf("VoucherFields has drifted from SignedVoucher:\n%s\n\nUpdate VoucherFields in pkg/gateway/voucher.go so it matches SignedVoucher's json tags in declaration order (excluding \"digest\").", diff)
	}
}

// TestDescriptorMismatch_DetectsDrift proves the comparison helper actually
// flags every drift shape, so a green TestVoucherFields_MatchSignedVoucherJSONTags
// means something. Permanent table, not a one-off mutation.
func TestDescriptorMismatch_DetectsDrift(t *testing.T) {
	base := []string{"caller", "leagueId", "nonce", "signature"}

	cases := []struct {
		name     string
		desc     []string
		tags     []string
		wantFail bool
	}{
		{"identical", base, base, false},
		{"added tag", base, []string{"caller", "leagueId", "nonce", "signature", "driftProbe"}, true},
		{"removed tag", base, []string{"caller", "leagueId", "signature"}, true},
		{"renamed tag", base, []string{"caller", "leagueID", "nonce", "signature"}, true},
		{"reordered tags", base, []string{"caller", "nonce", "leagueId", "signature"}, true},
		{"signature not last", base, []string{"caller", "leagueId", "signature", "nonce"}, true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := descriptorMismatch(tc.desc, tc.tags)
			if tc.wantFail && got == "" {
				t.Fatalf("descriptorMismatch(%v, %v) = \"\" (match), want a reported mismatch", tc.desc, tc.tags)
			}
			if !tc.wantFail && got != "" {
				t.Fatalf("descriptorMismatch(%v, %v) = %q, want \"\" (match)", tc.desc, tc.tags, got)
			}
		})
	}
}

// TestVoucherFields_RenderContractTypeString renders the descriptor (minus its
// trailing "signature" entry, which is a struct member but is NOT signed over)
// back into the EIP-712 Voucher type string and pins it to
// contractVoucherTypeString — the string voucher_typehash_test.go already binds
// to the contract's on-chain VOUCHER_TYPEHASH.
//
// This is what makes a TYPE drift fail, not just a NAME drift: retyping
// leagueId from uint256 to uint128 in the descriptor would pass the json-tag
// test above but breaks here.
func TestVoucherFields_RenderContractTypeString(t *testing.T) {
	if len(VoucherFields) == 0 {
		t.Fatal("VoucherFields is empty")
	}
	signed := VoucherFields[:len(VoucherFields)-1]

	parts := make([]string, len(signed))
	for i, f := range signed {
		parts[i] = f.Type + " " + f.Name
	}
	got := "Voucher(" + strings.Join(parts, ",") + ")"

	if got != contractVoucherTypeString {
		t.Fatalf("VoucherFields renders a different EIP-712 Voucher type string than the contract's:\n  from VoucherFields: %s\n  contract (pinned):  %s\nThe descriptor served by GET /gateway/config must describe exactly what sign() signs.", got, contractVoucherTypeString)
	}
}

// TestVoucherFields_Shape pins the structural facts a client depends on:
// exactly 10 members, "signature"/"bytes" last, no "digest" — and that
// VoucherVersion still names THIS shape.
//
// The version pin matters because voucher_version is the one field a client can
// key off, and it is a hand-written constant: without this, growing the tuple to
// eleven members would still advertise "v3", telling a client "v3" about a tuple
// that is not v3. Changing the shape must force a decision about the name.
func TestVoucherFields_Shape(t *testing.T) {
	const want = 10

	if len(VoucherFields) == want && VoucherVersion != "v3" {
		t.Fatalf("VoucherVersion = %q for the 10-field tuple, want \"v3\"", VoucherVersion)
	}
	if len(VoucherFields) != want && VoucherVersion == "v3" {
		t.Fatalf("the tuple has %d members but VoucherVersion is still %q — a shape change must rename the version, or clients keying off it are told v3 about a tuple that is not v3", len(VoucherFields), VoucherVersion)
	}

	if len(VoucherFields) != want {
		t.Fatalf("len(VoucherFields) = %d, want %d", len(VoucherFields), want)
	}

	last := VoucherFields[len(VoucherFields)-1]
	if last.Name != "signature" || last.Type != "bytes" {
		t.Fatalf("last VoucherFields entry = %+v, want {Name:signature Type:bytes} — signature is a member of the Solidity struct and must stay last", last)
	}

	for i, f := range VoucherFields {
		if f.Name == "digest" {
			t.Fatalf("VoucherFields[%d] is %q — digest is diagnostic-only Go output and is NOT part of the on-chain tuple; it must never be advertised", i, f.Name)
		}
		if f.Name == "" || f.Type == "" {
			t.Fatalf("VoucherFields[%d] = %+v has an empty Name or Type", i, f)
		}
	}
}

// TestVoucherFields_ReproduceFunctionSelectors is the end-to-end proof of the
// claim GET /gateway/config makes: that a client can build the correct calldata
// from the descriptor ALONE, with no Gateway ABI on hand.
//
// It renders VoucherFields into the Solidity tuple form and recomputes the
// createLeague / applyLeague function selectors from it, asserting they equal
// the selectors this package actually signs over. Unlike
// TestVoucherFields_RenderContractTypeString — which covers only the 9 SIGNED
// members and so says nothing about the trailing "signature" entry — this
// exercises the full 10-member tuple, making it the only check that would catch
// a wrong type or position for "signature" itself.
//
// Comparing the 4 selector BYTES (not the signature strings) is deliberate:
// those bytes are what actually prefix the transaction, so a mismatch here is
// exactly a client whose calldata the contract would reject.
func TestVoucherFields_ReproduceFunctionSelectors(t *testing.T) {
	types := make([]string, len(VoucherFields))
	for i, f := range VoucherFields {
		types[i] = f.Type
	}
	tuple := "(" + strings.Join(types, ",") + ")"

	cases := []struct {
		name      string
		signature string
		want      []byte
	}{
		{"createLeague", "createLeague(" + tuple + ")", SelectorCreateLeague},
		{"applyLeague", "applyLeague(uint256," + tuple + ")", SelectorApplyLeague},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := computeSelector(tc.signature)
			if !bytes.Equal(got, tc.want) {
				t.Fatalf("selector rebuilt from VoucherFields does not match the one this package signs\n  rebuilt signature: %s\n  rebuilt selector:  0x%x\n  want selector:     0x%x\nA client encoding from GET /gateway/config would produce calldata the contract rejects.", tc.signature, got, tc.want)
			}
		})
	}
}
