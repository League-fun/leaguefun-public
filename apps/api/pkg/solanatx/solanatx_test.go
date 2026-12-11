package solanatx

import (
	"bytes"
	"crypto/ed25519"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"testing"
)

// web3jsVectors is produced by packages/solana/tests/go-transaction-vectors.test.ts,
// which fails when @solana/web3.js stops producing these exact values.
type web3jsVectors struct {
	Base58 []struct {
		Hex  string `json:"hex"`
		Text string `json:"text"`
	} `json:"base58"`
	OnCurve []struct {
		Hex     string `json:"hex"`
		OnCurve bool   `json:"onCurve"`
	} `json:"onCurve"`
	PDA []struct {
		Program  string   `json:"program"`
		SeedsHex []string `json:"seedsHex"`
		Address  string   `json:"address"`
		Bump     uint8    `json:"bump"`
	} `json:"pda"`
	ATA []struct {
		Wallet       string `json:"wallet"`
		Mint         string `json:"mint"`
		TokenProgram string `json:"tokenProgram"`
		Address      string `json:"address"`
	} `json:"ata"`
	TransferChecked []struct {
		Source      string `json:"source"`
		Mint        string `json:"mint"`
		Destination string `json:"destination"`
		Owner       string `json:"owner"`
		Amount      string `json:"amount"`
		Decimals    uint8  `json:"decimals"`
		Program     string `json:"program"`
		Accounts    []struct {
			Key      string `json:"key"`
			Signer   bool   `json:"signer"`
			Writable bool   `json:"writable"`
		} `json:"accounts"`
		DataHex string `json:"dataHex"`
	} `json:"transferChecked"`
	Ed25519 []struct {
		SeedHex    string `json:"seedHex"`
		MessageHex string `json:"messageHex"`
		DataHex    string `json:"dataHex"`
	} `json:"ed25519"`
	Messages []struct {
		Version      string `json:"version"`
		Payer        string `json:"payer"`
		Blockhash    string `json:"blockhash"`
		Instructions []struct {
			Program  string `json:"program"`
			Accounts []struct {
				Key      string `json:"key"`
				Signer   bool   `json:"signer"`
				Writable bool   `json:"writable"`
			} `json:"accounts"`
			DataHex string `json:"dataHex"`
		} `json:"instructions"`
		Tables []struct {
			Address   string   `json:"address"`
			Addresses []string `json:"addresses"`
		} `json:"tables"`
		MessageHex     string   `json:"messageHex"`
		SignerSeedsHex []string `json:"signerSeedsHex"`
		TransactionHex string   `json:"transactionHex"`
	} `json:"messages"`
}

func loadVectors(t *testing.T) web3jsVectors {
	t.Helper()
	raw, err := os.ReadFile("testdata/web3js-vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var vectors web3jsVectors
	if err = json.Unmarshal(raw, &vectors); err != nil {
		t.Fatal(err)
	}
	if len(vectors.Base58) == 0 || len(vectors.OnCurve) == 0 || len(vectors.PDA) == 0 || len(vectors.ATA) == 0 || len(vectors.TransferChecked) == 0 || len(vectors.Ed25519) == 0 || len(vectors.Messages) != 2 {
		t.Fatal("vector file is incomplete")
	}
	return vectors
}

func mustHex(t *testing.T, value string) []byte {
	t.Helper()
	decoded, err := hex.DecodeString(value)
	if err != nil {
		t.Fatal(err)
	}
	return decoded
}

func key(t *testing.T, value string) PublicKey {
	t.Helper()
	parsed, err := ParsePublicKey(value)
	if err != nil {
		t.Fatalf("%s: %v", value, err)
	}
	return parsed
}

func TestBase58MatchesWeb3js(t *testing.T) {
	for _, vector := range loadVectors(t).Base58 {
		raw := mustHex(t, vector.Hex)
		if got := EncodeBase58(raw); got != vector.Text {
			t.Fatalf("encode %s = %s, want %s", vector.Hex, got, vector.Text)
		}
		decoded, err := DecodeBase58(vector.Text)
		if err != nil || !bytes.Equal(decoded, raw) {
			t.Fatalf("decode %s = %x %v", vector.Text, decoded, err)
		}
	}
	if _, err := ParsePublicKey("111111111111111111111111111111111"); err == nil {
		t.Fatal("a non-canonical 33-character key parsed")
	}
}

func TestOnCurveMatchesWeb3js(t *testing.T) {
	on, off := 0, 0
	for _, vector := range loadVectors(t).OnCurve {
		if got := IsOnCurve([32]byte(mustHex(t, vector.Hex))); got != vector.OnCurve {
			t.Fatalf("IsOnCurve(%s) = %v, want %v", vector.Hex, got, vector.OnCurve)
		}
		if vector.OnCurve {
			on++
		} else {
			off++
		}
	}
	if on == 0 || off == 0 {
		t.Fatal("vectors must hold both on-curve and off-curve points")
	}
}

func TestProgramAndTokenAddressesMatchWeb3js(t *testing.T) {
	vectors := loadVectors(t)
	below := false
	for _, vector := range vectors.PDA {
		seeds := make([][]byte, len(vector.SeedsHex))
		for i, seed := range vector.SeedsHex {
			seeds[i] = mustHex(t, seed)
		}
		address, bump, err := FindProgramAddress(seeds, key(t, vector.Program))
		if err != nil || address.String() != vector.Address || bump != vector.Bump {
			t.Fatalf("PDA %v = %s/%d %v, want %s/%d", vector.SeedsHex, address, bump, err, vector.Address, vector.Bump)
		}
		below = below || bump < 255
	}
	if !below {
		t.Fatal("vectors must include a bump below 255, which proves the on-curve rejection")
	}
	for _, vector := range vectors.ATA {
		address, err := AssociatedTokenAddress(key(t, vector.Wallet), key(t, vector.Mint), key(t, vector.TokenProgram))
		if err != nil || address.String() != vector.Address {
			t.Fatalf("ATA = %s %v, want %s", address, err, vector.Address)
		}
	}
	if _, err := CreateProgramAddress([][]byte{make([]byte, 33)}, PublicKey{}); err == nil {
		t.Fatal("a 33-byte seed was accepted")
	}
}

func TestEd25519VerificationMatchesWeb3js(t *testing.T) {
	for _, vector := range loadVectors(t).Ed25519 {
		private := ed25519.NewKeyFromSeed(mustHex(t, vector.SeedHex))
		message := mustHex(t, vector.MessageHex)
		signature := Signature(ed25519.Sign(private, message))
		instruction, err := Ed25519Verification(PublicKeyOf(private), signature, message)
		if err != nil || hex.EncodeToString(instruction.Data) != vector.DataHex || instruction.Program != Ed25519Program || len(instruction.Accounts) != 0 {
			t.Fatalf("Ed25519 data = %x %v, want %s", instruction.Data, err, vector.DataHex)
		}
	}
}

func TestMessagesAndTransactionsMatchWeb3js(t *testing.T) {
	for _, vector := range loadVectors(t).Messages {
		t.Run(vector.Version, func(t *testing.T) {
			instructions := make([]Instruction, len(vector.Instructions))
			for i, value := range vector.Instructions {
				instructions[i] = Instruction{Program: key(t, value.Program), Data: mustHex(t, value.DataHex)}
				for _, account := range value.Accounts {
					instructions[i].Accounts = append(instructions[i].Accounts, AccountMeta{key(t, account.Key), account.Signer, account.Writable})
				}
			}
			blockhash, err := ParseHash(vector.Blockhash)
			if err != nil {
				t.Fatal(err)
			}
			var message Message
			tables := map[PublicKey][]PublicKey{}
			if vector.Version == "legacy" {
				message, err = CompileLegacy(key(t, vector.Payer), instructions, blockhash)
			} else {
				var lookups []LookupTable
				for _, table := range vector.Tables {
					lookup := LookupTable{Address: key(t, table.Address)}
					for _, address := range table.Addresses {
						lookup.Addresses = append(lookup.Addresses, key(t, address))
					}
					lookups = append(lookups, lookup)
					tables[lookup.Address] = lookup.Addresses
				}
				message, err = CompileV0(key(t, vector.Payer), instructions, blockhash, lookups)
			}
			if err != nil {
				t.Fatal(err)
			}
			serialized, err := message.Serialize()
			if err != nil || hex.EncodeToString(serialized) != vector.MessageHex {
				t.Fatalf("message = %x %v\nwant %s", serialized, err, vector.MessageHex)
			}
			transaction := NewTransaction(message)
			for _, seed := range vector.SignerSeedsHex {
				if err = transaction.Sign(ed25519.NewKeyFromSeed(mustHex(t, seed))); err != nil {
					t.Fatal(err)
				}
			}
			wire, err := transaction.Serialize()
			if err != nil || hex.EncodeToString(wire) != vector.TransactionHex {
				t.Fatalf("transaction = %x %v\nwant %s", wire, err, vector.TransactionHex)
			}
			parsed, err := ParseTransaction(wire)
			if err != nil {
				t.Fatal(err)
			}
			if empty, err := parsed.Verify(); err != nil || len(empty) != 0 {
				t.Fatalf("parsed transaction verify: %v %v", empty, err)
			}
			accounts, err := parsed.Message.Accounts(tables)
			if err != nil {
				t.Fatal(err)
			}
			for i, compiled := range parsed.Message.Instructions {
				if accounts[compiled.ProgramIndex].Key != instructions[i].Program || len(compiled.Accounts) != len(instructions[i].Accounts) {
					t.Fatalf("instruction %d program or width differs", i)
				}
				for j, index := range compiled.Accounts {
					want := instructions[i].Accounts[j]
					got := accounts[index]
					if got.Key != want.Key || (want.IsSigner && !got.IsSigner) || (want.IsWritable && !got.IsWritable) {
						t.Fatalf("instruction %d account %d = %+v, want %+v", i, j, got, want)
					}
				}
			}
			if vector.Version == "v0" && len(parsed.Message.Lookups) == 0 {
				t.Fatal("the v0 vector loads no account from its table")
			}
		})
	}
}

func TestParseTransactionRefusesMalformedBytes(t *testing.T) {
	vector := loadVectors(t).Messages[1]
	wire := mustHex(t, vector.TransactionHex)
	for name, value := range map[string][]byte{
		"truncated":       wire[:len(wire)-1],
		"trailing":        append(append([]byte(nil), wire...), 0),
		"no signatures":   append([]byte{0}, wire[1+64*int(wire[0]):]...),
		"oversized":       make([]byte, PacketSize+1),
		"non-short count": append([]byte{0x83, 0x00}, wire[1:]...),
	} {
		if _, err := ParseTransaction(value); !errors.Is(err, ErrMalformed) {
			t.Fatalf("%s: err = %v", name, err)
		}
	}
	parsed, _ := ParseTransaction(wire)
	parsed.Signatures[1][0] ^= 1
	if _, err := parsed.Verify(); err == nil {
		t.Fatal("a corrupted signature verified")
	}
}

func TestParsePrivateKeyAcceptsBothCLIFormsAndRefusesMixedHalves(t *testing.T) {
	private := ed25519.NewKeyFromSeed(bytes.Repeat([]byte{9}, 32))
	jsonForm, _ := json.Marshal(func() []int {
		out := make([]int, len(private))
		for i, value := range private {
			out[i] = int(value)
		}
		return out
	}())
	for name, text := range map[string]string{"json": string(jsonForm), "base58": EncodeBase58(private)} {
		parsed, err := ParsePrivateKey(text)
		if err != nil || !bytes.Equal(parsed, private) {
			t.Fatalf("%s: %v", name, err)
		}
	}
	mixed := append(append([]byte(nil), private[:32]...), bytes.Repeat([]byte{1}, 32)...)
	for name, text := range map[string]string{"mixed halves": EncodeBase58(mixed), "seed only": EncodeBase58(private[:32]), "bad json": "[1,2,300]"} {
		if _, err := ParsePrivateKey(text); !errors.Is(err, ErrPrivateKey) {
			t.Fatalf("%s: err = %v", name, err)
		}
	}
}

func TestNativeInstructionsRoundTrip(t *testing.T) {
	transfer := Transfer(PublicKey{1}, PublicKey{2}, 1_000)
	if lamports, ok := ParseTransfer(transfer.Data); !ok || lamports != 1_000 {
		t.Fatalf("transfer = %d %v", lamports, ok)
	}
	limit, err := ParseComputeBudget(SetComputeUnitLimit(300_000).Data)
	if err != nil || limit.Limit == nil || *limit.Limit != 300_000 {
		t.Fatalf("limit = %+v %v", limit, err)
	}
	price, err := ParseComputeBudget(SetComputeUnitPrice(7).Data)
	if err != nil || price.Price == nil || *price.Price != 7 {
		t.Fatalf("price = %+v %v", price, err)
	}
	if _, err = ParseComputeBudget([]byte{1, 0, 0, 0, 0}); err == nil {
		t.Fatal("a heap-frame request parsed")
	}
	create, err := CreateAssociatedTokenAccount(PublicKey{1}, PublicKey{2}, PublicKey{3}, TokenProgram)
	if err != nil || !IsCreateAssociatedTokenAccount(create.Data) || len(create.Accounts) != 6 {
		t.Fatalf("create = %+v %v", create, err)
	}
	table := append(append([]byte{1, 0, 0, 0}, make([]byte, 52)...), bytes.Repeat([]byte{5}, 64)...)
	addresses, err := ParseLookupTable(table)
	if err != nil || len(addresses) != 2 || addresses[1][0] != 5 {
		t.Fatalf("table = %v %v", addresses, err)
	}
}

// A provider RPC URL carries its API key, so no error may print it.
func TestRPCErrorsNeverCarryTheEndpoint(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.Contains(r.URL.Path, "error") {
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"error":{"code":-32002,"message":"Transaction simulation failed"}}`))
			return
		}
		w.WriteHeader(http.StatusTooManyRequests)
	}))
	defer server.Close()
	rpc, err := NewRPC(server.URL+"/rpc/KEY-7c1e?api-key=KEY-7c1e", nil)
	if err != nil {
		t.Fatal(err)
	}
	_, statusErr := rpc.BlockHeight(t.Context(), Finalized)
	failing, _ := NewRPC(server.URL+"/error/KEY-7c1e", nil)
	_, rpcErr := failing.SendTransaction(t.Context(), []byte{1}, false)
	var typed *RPCError
	if !errors.As(rpcErr, &typed) || typed.Code != -32002 {
		t.Fatalf("RPC error = %v", rpcErr)
	}
	for _, err := range []error{statusErr, rpcErr} {
		if err == nil || strings.Contains(err.Error(), "KEY-7c1e") {
			t.Fatalf("error = %v", err)
		}
	}
}

func TestRPCDecodesStatusesAccountsAndBlockhash(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var request struct {
			Method string `json:"method"`
		}
		_ = json.NewDecoder(r.Body).Decode(&request)
		responses := map[string]string{
			"getLatestBlockhash":   `{"context":{"slot":9},"value":{"blockhash":"11111111111111111111111111111112","lastValidBlockHeight":150}}`,
			"getSignatureStatuses": `{"context":{"slot":9},"value":[{"slot":7,"confirmations":null,"err":{"InstructionError":[0,{"Custom":1}]},"confirmationStatus":"finalized"},null]}`,
			"getMultipleAccounts":  `{"context":{"slot":9},"value":[{"owner":"11111111111111111111111111111111","lamports":5,"data":["AQI=","base64"]},null]}`,
		}
		_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":` + responses[request.Method] + `}`))
	}))
	defer server.Close()
	rpc, _ := NewRPC(server.URL, nil)
	hash, lastValid, err := rpc.LatestBlockhash(t.Context(), Finalized)
	if err != nil || hash != (Hash{31: 1}) || lastValid != 150 {
		t.Fatalf("blockhash = %s %d %v", hash, lastValid, err)
	}
	statuses, err := rpc.SignatureStatuses(t.Context(), []Signature{{1}, {2}})
	if err != nil || statuses[1] != nil || !statuses[0].Failed() || !statuses[0].Finalized() || statuses[0].Slot != 7 {
		t.Fatalf("statuses = %+v %v", statuses, err)
	}
	accounts, slot, err := rpc.Accounts(t.Context(), []PublicKey{{1}, {2}}, Finalized)
	if err != nil || slot != 9 || accounts[1] != nil || accounts[0].Lamports != 5 || !bytes.Equal(accounts[0].Data, []byte{1, 2}) {
		t.Fatalf("accounts = %+v %d %v", accounts, slot, err)
	}
}

func TestTransferCheckedMatchesTheTokenClient(t *testing.T) {
	for _, vector := range loadVectors(t).TransferChecked {
		amount, err := strconv.ParseUint(vector.Amount, 10, 64)
		if err != nil {
			t.Fatal(err)
		}
		got := TransferChecked(key(t, vector.Source), key(t, vector.Mint), key(t, vector.Destination), key(t, vector.Owner),
			amount, vector.Decimals, key(t, vector.Program))
		if got.Program != key(t, vector.Program) || hex.EncodeToString(got.Data) != vector.DataHex || len(got.Accounts) != len(vector.Accounts) {
			t.Fatalf("TransferChecked = %+v, want %+v", got, vector)
		}
		for i, account := range vector.Accounts {
			meta := got.Accounts[i]
			if meta.Key != key(t, account.Key) || meta.IsSigner != account.Signer || meta.IsWritable != account.Writable {
				t.Fatalf("account %d = %+v, want %+v", i, meta, account)
			}
		}
	}
}

func TestTokenAccountReceivesOnlyAnInitializedAccountOfTheOwnerAndMint(t *testing.T) {
	mint, owner := PublicKey{1}, PublicKey{2}
	account := func(edit func(*Account)) *Account {
		data := make([]byte, 165)
		copy(data[0:], mint[:])
		copy(data[32:], owner[:])
		data[108] = 1
		a := &Account{Owner: TokenProgram, Data: data}
		if edit != nil {
			edit(a)
		}
		return a
	}
	if !TokenAccountReceives(account(nil), TokenProgram, mint, owner) {
		t.Fatal("refused a valid token account")
	}
	refused := map[string]*Account{
		"an absent account":         nil,
		"a system account with SOL": account(func(a *Account) { a.Owner, a.Data = SystemProgram, nil }),
		"another mint":              account(func(a *Account) { a.Data[0] = 9 }),
		"another owner":             account(func(a *Account) { a.Data[32] = 9 }),
		"a frozen account":          account(func(a *Account) { a.Data[108] = 2 }),
		"an uninitialized account":  account(func(a *Account) { a.Data[108] = 0 }),
		"a short account":           account(func(a *Account) { a.Data = a.Data[:120] }),
	}
	for name, a := range refused {
		if TokenAccountReceives(a, TokenProgram, mint, owner) {
			t.Errorf("accepted %s", name)
		}
	}
}

func TestTokenAccountAmountReadsTheBalance(t *testing.T) {
	data := make([]byte, 165)
	data[64], data[71] = 0x40, 0x01
	amount, err := TokenAccountAmount(data)
	if err != nil || amount != 0x0100000000000040 {
		t.Fatalf("amount = %#x, %v", amount, err)
	}
	if _, err := TokenAccountAmount(data[:71]); err == nil {
		t.Fatal("a short account read as a token account")
	}
}
