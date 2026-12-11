package gateway

//go:generate abigen --abi gateway.abi --pkg gateway --type Gateway --out gateway.go
//go:generate abigen --abi erc20.abi --pkg gateway --type ERC20 --out erc20.go

import (
	"context"
	"fmt"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/ethclient"
)

// Client bundles the RPC transports the scheduler/API use to talk to the
// Gateway contract.
//
// EthClient / Gateway are bound to the request/response (HTTP) transport and
// carry ALL eth_call / eth_getLogs / eth_blockNumber / tx-submission traffic.
//
// WSClient / WSGateway are bound to the WebSocket transport and exist SOLELY
// for eth_subscribe (the scheduler's Watch* event subscriptions). They are nil
// on an HTTP-only client (NewClient) — only NewClientWithTransports populates
// them. Routing the bursty getLogs polling onto a separate socket from the
// long-lived subscription stream is what kills the WS framing corruption that
// dropped events under load. Splitting them is CU-neutral: every eth_getLogs
// is billed identically over HTTP or WS, so no call's frequency or count
// changes — only the socket it travels on.
type Client struct {
	EthClient *ethclient.Client
	Gateway   *Gateway
	Address   common.Address

	// WSClient / WSGateway are the WebSocket-bound transport, reserved for
	// eth_subscribe. nil unless built via NewClientWithTransports.
	WSClient  *ethclient.Client
	WSGateway *Gateway
}

// NewClient dials a single (HTTP) transport and binds the Gateway to it. Used
// by the API and the scheduler's long-lived client, which never subscribe —
// they only make request/response calls. The WS fields are left nil.
func NewClient(rpcURL string, contractAddr string) (*Client, error) {
	client, err := ethclient.Dial(rpcURL)
	if err != nil {
		return nil, fmt.Errorf("failed to connect to Ethereum RPC: %w", err)
	}

	address := common.HexToAddress(contractAddr)
	gateway, err := NewGateway(address, client)
	if err != nil {
		return nil, fmt.Errorf("failed to instantiate Gateway contract: %w", err)
	}

	return &Client{
		EthClient: client,
		Gateway:   gateway,
		Address:   address,
	}, nil
}

// NewClientWithTransports dials TWO sockets — an HTTP client for all
// request/response RPC and a WebSocket client reserved for eth_subscribe — and
// binds a separate Gateway instance to each. The abigen Gateway binding wraps
// exactly one backend, so a second WS-bound binding (WSGateway) is required to
// route the Watch* subscriptions onto the WS socket while every call/getLogs
// goes through the HTTP-bound Gateway. Close() shuts down both sockets.
//
// This is the dual-transport constructor for the scheduler's per-session sync
// client. On any dial/bind failure BOTH sockets are closed before
// returning so a half-open connection is never leaked.
func NewClientWithTransports(httpURL, wsURL, contractAddr string) (*Client, error) {
	httpClient, err := ethclient.Dial(httpURL)
	if err != nil {
		return nil, fmt.Errorf("failed to connect to HTTP RPC: %w", err)
	}

	wsClient, err := ethclient.Dial(wsURL)
	if err != nil {
		httpClient.Close()
		return nil, fmt.Errorf("failed to connect to WebSocket RPC: %w", err)
	}

	address := common.HexToAddress(contractAddr)
	gw, err := NewGateway(address, httpClient)
	if err != nil {
		httpClient.Close()
		wsClient.Close()
		return nil, fmt.Errorf("failed to instantiate HTTP Gateway contract: %w", err)
	}
	wsGateway, err := NewGateway(address, wsClient)
	if err != nil {
		httpClient.Close()
		wsClient.Close()
		return nil, fmt.Errorf("failed to instantiate WebSocket Gateway contract: %w", err)
	}

	return &Client{
		EthClient: httpClient,
		Gateway:   gw,
		Address:   address,
		WSClient:  wsClient,
		WSGateway: wsGateway,
	}, nil
}

func (c *Client) Close() {
	if c.EthClient != nil {
		c.EthClient.Close()
	}
	if c.WSClient != nil {
		c.WSClient.Close()
	}
}

// GetBlockNumber returns the current latest block number
func (c *Client) GetBlockNumber(ctx context.Context) (uint64, error) {
	return c.EthClient.BlockNumber(ctx)
}

// GetPaymentTokenDecimals returns the decimals of the gateway's payment token
func (c *Client) GetPaymentTokenMetadata(ctx context.Context) (address common.Address, decimals uint8, err error) {
	addr, err := c.Gateway.PaymentToken(nil)
	if err != nil {
		return common.Address{}, 0, fmt.Errorf("failed to get payment token address: %w", err)
	}

	token, err := NewERC20(addr, c.EthClient)
	if err != nil {
		return addr, 0, fmt.Errorf("failed to instantiate ERC20: %w", err)
	}

	dec, err := token.Decimals(nil)
	if err != nil {
		return addr, 0, fmt.Errorf("failed to get token decimals: %w", err)
	}

	return addr, dec, nil
}
