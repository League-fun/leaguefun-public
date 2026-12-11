import {
  concat,
  encodeFunctionData,
  erc20Abi,
  type Hex,
  numberToHex,
  pad,
  sha256,
  stringToBytes,
  toHex,
} from "viem";
import { encodeApprove, encodeUsdcTransfer } from "./chain/encode.ts";

export interface PreparedTransaction {
  to: `0x${string}`;
  value: string;
  data: Hex;
  description: string;
  method: string;
  abi: string;
  parameters: PreparedTransactionParameter[];
}

interface PreparedTransactionParameter {
  name: string;
  type: string;
  value: string;
  unit?: "usdc";
}

const gatewayAdminAbi = [
  {
    type: "function",
    name: "sponsorLeague",
    stateMutability: "nonpayable",
    inputs: [
      { name: "leagueId", type: "uint256" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [],
  },
  {
    type: "function",
    name: "proposeUpgrade",
    stateMutability: "nonpayable",
    inputs: [
      { name: "newImplementation", type: "address" },
      { name: "data", type: "bytes" },
    ],
    outputs: [],
  },
  {
    type: "function",
    name: "approveUpgrade",
    stateMutability: "nonpayable",
    inputs: [
      { name: "expectedImpl", type: "address" },
      { name: "data", type: "bytes" },
    ],
    outputs: [],
  },
  {
    type: "function",
    name: "cancelUpgrade",
    stateMutability: "nonpayable",
    inputs: [],
    outputs: [],
  },
  {
    type: "function",
    name: "pause",
    stateMutability: "nonpayable",
    inputs: [],
    outputs: [],
  },
  {
    type: "function",
    name: "unpause",
    stateMutability: "nonpayable",
    inputs: [],
    outputs: [],
  },
  {
    type: "function",
    name: "setProPrice",
    stateMutability: "nonpayable",
    inputs: [{ name: "newPrice", type: "uint256" }],
    outputs: [],
  },
  {
    type: "function",
    name: "setFeeRecipient",
    stateMutability: "nonpayable",
    inputs: [{ name: "newFeeRecipient", type: "address" }],
    outputs: [],
  },
  {
    type: "function",
    name: "cancelLeague",
    stateMutability: "nonpayable",
    inputs: [{ name: "leagueId", type: "uint256" }],
    outputs: [],
  },
  {
    type: "function",
    name: "rescueTokens",
    stateMutability: "nonpayable",
    inputs: [
      { name: "token", type: "address" },
      { name: "to", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [],
  },
] as const;

function calldataOf(request: { data?: Hex }): Hex {
  if (!request.data) throw new Error("encoder returned no calldata");
  return request.data;
}

export function prepareBaseTransfer(
  token: `0x${string}`,
  to: `0x${string}`,
  amount: bigint,
): PreparedTransaction {
  return {
    to: token,
    value: "0",
    data: calldataOf(encodeUsdcTransfer({ usdcAddress: token, to, amount })),
    description: "Transfer USDC",
    ...transactionMetadata(functionFragment(erc20Abi, "transfer")),
    parameters: [
      { name: "recipient", type: "address", value: to },
      {
        name: "amount",
        type: "uint256",
        value: amount.toString(),
        unit: "usdc",
      },
    ],
  };
}

export function prepareBaseSponsor(
  token: `0x${string}`,
  gateway: `0x${string}`,
  leagueId: bigint,
  amount: bigint,
): PreparedTransaction[] {
  return [
    {
      to: token,
      value: "0",
      data: calldataOf(
        encodeApprove({ usdcAddress: token, spender: gateway, value: amount }),
      ),
      description: "Approve Gateway to spend USDC",
      ...transactionMetadata(functionFragment(erc20Abi, "approve")),
      parameters: [
        { name: "spender", type: "address", value: gateway },
        {
          name: "amount",
          type: "uint256",
          value: amount.toString(),
          unit: "usdc",
        },
      ],
    },
    {
      to: gateway,
      value: "0",
      data: encodeFunctionData({
        abi: gatewayAdminAbi,
        functionName: "sponsorLeague",
        args: [leagueId, amount],
      }),
      description: "Sponsor league",
      ...transactionMetadata(gatewayAdminAbi[0]),
      parameters: [
        { name: "leagueId", type: "uint256", value: leagueId.toString() },
        {
          name: "amount",
          type: "uint256",
          value: amount.toString(),
          unit: "usdc",
        },
      ],
    },
  ];
}

type GatewayCall =
  | { name: "proposeUpgrade" | "approveUpgrade"; args: [`0x${string}`, Hex] }
  | { name: "cancelUpgrade" | "pause" | "unpause"; args: [] }
  | { name: "setProPrice" | "cancelLeague"; args: [bigint] }
  | { name: "setFeeRecipient"; args: [`0x${string}`] }
  | { name: "rescueTokens"; args: [`0x${string}`, `0x${string}`, bigint] };

export function prepareGatewayCall(
  gateway: `0x${string}`,
  call: GatewayCall,
): PreparedTransaction {
  const fragment = functionFragment(gatewayAdminAbi, call.name);
  return {
    to: gateway,
    value: "0",
    data: encodeFunctionData({
      abi: gatewayAdminAbi,
      functionName: call.name,
      args: call.args,
    } as never),
    description: call.name,
    ...transactionMetadata(fragment),
    parameters: gatewayCallParameters(call),
  };
}

type FunctionFragment = {
  readonly name: string;
  readonly inputs: readonly { readonly type: string }[];
};

function functionFragment(
  abi: readonly FunctionFragment[],
  name: string,
): FunctionFragment {
  const fragment = abi.find((entry) => entry.name === name);
  if (!fragment) throw new Error(`ABI function not found: ${name}`);
  return fragment;
}

function transactionMetadata(fragment: FunctionFragment) {
  return {
    method: `${fragment.name}(${fragment.inputs.map((input) => input.type).join(",")})`,
    abi: JSON.stringify([fragment]),
  };
}

function gatewayCallParameters(
  call: GatewayCall,
): PreparedTransactionParameter[] {
  switch (call.name) {
    case "proposeUpgrade":
      return [
        { name: "newImplementation", type: "address", value: call.args[0] },
        { name: "data", type: "bytes", value: call.args[1] },
      ];
    case "approveUpgrade":
      return [
        { name: "expectedImpl", type: "address", value: call.args[0] },
        { name: "data", type: "bytes", value: call.args[1] },
      ];
    case "setProPrice":
      return [
        {
          name: "newPrice",
          type: "uint256",
          value: call.args[0].toString(),
          unit: "usdc",
        },
      ];
    case "cancelLeague":
      return [
        { name: "leagueId", type: "uint256", value: call.args[0].toString() },
      ];
    case "setFeeRecipient":
      return [
        { name: "newFeeRecipient", type: "address", value: call.args[0] },
      ];
    case "rescueTokens":
      return [
        { name: "token", type: "address", value: call.args[0] },
        { name: "to", type: "address", value: call.args[1] },
        { name: "amount", type: "uint256", value: call.args[2].toString() },
      ];
    case "cancelUpgrade":
    case "pause":
    case "unpause":
      return [];
  }
}

export function safeTransactionBuilderJson(
  chainId: string,
  transactions: PreparedTransaction[],
): string {
  return JSON.stringify(
    {
      version: "1.0",
      chainId,
      createdAt: Date.now(),
      meta: {
        name: "league.fun chain operation",
        description: "Prepared by the admin dashboard",
      },
      transactions: transactions.map(({ to, value, data }) => ({
        to,
        value,
        data,
      })),
    },
    null,
    2,
  );
}

export function anchorDiscriminator(name: string): Hex {
  return toHex(sha256(stringToBytes(`global:${name}`), "bytes").slice(0, 8));
}

export function encodeAnchorU64(name: string, amount: bigint): Hex {
  const bytes = numberToHex(amount, { size: 8 });
  const littleEndian = toHex(Uint8Array.from(reverseHexBytes(bytes)));
  return concat([anchorDiscriminator(name), littleEndian]);
}

export function encodeAnchorBool(name: string, value: boolean): Hex {
  return concat([anchorDiscriminator(name), value ? "0x01" : "0x00"]);
}

function reverseHexBytes(hex: Hex): number[] {
  const padded = pad(hex, { size: 8 }).slice(2).match(/.{2}/g) ?? [];
  return padded.reverse().map((byte) => Number.parseInt(byte, 16));
}
