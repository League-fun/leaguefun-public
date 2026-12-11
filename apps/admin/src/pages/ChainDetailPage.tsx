import {
  anchorDiscriminator,
  encodeAnchorBool,
  encodeAnchorU64,
  formatAtomicInput,
  formatUsdcAmount,
  type PreparedTransaction,
  parseAtomic,
  parseDecimalAtomic,
  parseUsdcDecimal,
  prepareBaseSponsor,
  prepareBaseTransfer,
  prepareGatewayCall,
  safeTransactionBuilderJson,
  shortenHex,
  U64_MAX,
} from "@leaguefun/core";
import {
  Badge,
  Button,
  Card,
  DataTable,
  type DataTableColumn,
  EmptyState,
  ErrorState,
  Input,
  Skeleton,
  StatTile,
  TabPanel,
  Tabs,
} from "@leaguefun/ui";
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import type { AdminChainReport } from "../lib/api";
import {
  forecastReadError,
  nativeBalance,
  statusTone,
  usdcOrUnknown,
} from "../lib/chainPresentation";
import { explorerUrl } from "../lib/chains";
import { chainDetailQuery } from "../lib/queries";

type DetailTab = "overview" | "sponsorship" | "addresses" | "operations";
const tabs = [
  { value: "overview", label: "Overview" },
  { value: "sponsorship", label: "Sponsorship" },
  { value: "addresses", label: "Addresses" },
  { value: "operations", label: "Operations" },
] as const;

const roleAddress = (chain: AdminChainReport, role: string) =>
  chain.addresses.find((row) => row.role === role)?.address ?? "";

function ExplorerLink({
  template,
  address,
}: {
  template: string;
  address: string;
}) {
  const href = explorerUrl(template, address);
  if (!href) return null;
  return (
    <a
      className="text-accent hover:underline"
      href={href}
      target="_blank"
      rel="noreferrer"
    >
      Explorer
    </a>
  );
}

type SignerOperation = AdminChainReport["signer"]["operations"][number];
type ForecastRow = AdminChainReport["forecast"][number];
type SponsoredLeague = AdminChainReport["sponsored_leagues"][number];
type ChainAddress = AdminChainReport["addresses"][number];

const signerOperationColumns: DataTableColumn<SignerOperation>[] = [
  {
    key: "name",
    header: "Operation",
    sortValue: (row) => row.name,
    cell: (row) => row.name,
  },
  {
    key: "cost",
    header: "Cost",
    sortValue: (row) => BigInt(row.cost_atomic),
    cell: (row) => `${row.cost_atomic} atomic`,
  },
  {
    key: "left",
    header: "Operations left",
    sortValue: (row) => row.left,
    cell: (row) => row.left,
  },
];

const forecastColumns: DataTableColumn<ForecastRow>[] = [
  {
    key: "time",
    header: "Time",
    sortValue: (row) => row.at,
    cell: (row) => new Date(row.at).toLocaleString(),
  },
  {
    key: "seed",
    header: "Seed",
    sortValue: (row) => BigInt(row.amount),
    cell: (row) => formatUsdcAmount(parseAtomic(row.amount) ?? 0n),
  },
  {
    key: "source",
    header: "Source",
    sortValue: (row) => row.name,
    cell: (row) => row.name,
  },
  {
    key: "allocable",
    header: "Allocable after",
    sortValue: (row) =>
      row.uncovered
        ? null
        : row.allocable_after == null
          ? null
          : BigInt(row.allocable_after),
    cell: (row) =>
      row.uncovered ? "Mints unseeded" : usdcOrUnknown(row.allocable_after),
  },
];

function sponsoredLeagueColumns(
  chain: AdminChainReport,
): DataTableColumn<SponsoredLeague>[] {
  return [
    {
      key: "league",
      header: "League",
      sortValue: (league) => league.name,
      cell: (league) => (
        <span className="font-medium text-text">{league.name}</span>
      ),
    },
    {
      key: "requested",
      header: "Requested",
      sortValue: (league) => BigInt(league.requested),
      cell: (league) => formatUsdcAmount(parseAtomic(league.requested) ?? 0n),
    },
    {
      key: "applied",
      header: "Applied",
      sortValue: (league) => BigInt(league.applied),
      cell: (league) => formatUsdcAmount(parseAtomic(league.applied) ?? 0n),
    },
    {
      key: "missing",
      header: "Missing",
      sortValue: (league) => BigInt(league.missing),
      cell: (league) => (
        <span
          className={BigInt(league.missing) > 0n ? "text-danger" : undefined}
        >
          {formatUsdcAmount(parseAtomic(league.missing) ?? 0n)}
        </span>
      ),
    },
    {
      key: "players",
      header: "Players",
      sortValue: (league) => league.players,
      cell: (league) => league.players,
    },
    {
      key: "enrollment",
      header: "Enrollment closes",
      sortValue: (league) => league.enrollment_end,
      cell: (league) => new Date(league.enrollment_end).toLocaleString(),
    },
    {
      key: "actions",
      header: "",
      cell: (league) =>
        league.state === "open" &&
        BigInt(league.missing) > 0n &&
        league.native_reference ? (
          <Link
            className="text-accent hover:underline"
            to={`/chains/${encodeURIComponent(chain.key)}/ops/sponsor-league?league=${encodeURIComponent(league.native_reference)}&amount=${league.missing}&name=${encodeURIComponent(league.name)}`}
          >
            Sponsor
          </Link>
        ) : league.state === "funding_closed" ? (
          <span className="text-text-muted">Funding closed</span>
        ) : null,
    },
  ];
}

function addressColumns(
  chain: AdminChainReport,
): DataTableColumn<ChainAddress>[] {
  return [
    {
      key: "role",
      header: "Role",
      sortValue: (row) => row.role,
      cell: (row) => (
        <span className="font-medium text-text">
          {row.role}
          <span className="block text-xs font-normal text-text-muted">
            {row.note}
          </span>
        </span>
      ),
    },
    {
      key: "address",
      header: "Address / value",
      sortValue: (row) => row.address ?? row.value,
      cell: (row) => (
        <code>
          {row.address ? shortenHex(row.address) : (row.value ?? "—")}
        </code>
      ),
    },
    {
      key: "check",
      header: "Check",
      sortValue: (row) => row.check,
      cell: (row) => <AddressCheck check={row.check} />,
    },
    {
      key: "actions",
      header: "",
      nowrap: true,
      cell: (row) =>
        row.address ? (
          <>
            <button
              type="button"
              className="mr-3 text-accent hover:underline"
              onClick={() =>
                void navigator.clipboard.writeText(row.address ?? "")
              }
            >
              Copy
            </button>
            <ExplorerLink
              template={chain.explorer_address}
              address={row.address}
            />
          </>
        ) : null,
    },
  ];
}

function Overview({ chain }: { chain: AdminChainReport }) {
  const peak = chain.signer.projection.reduce(
    (max, point) =>
      point.balance_atomic.length > max.length ||
      (point.balance_atomic.length === max.length && point.balance_atomic > max)
        ? point.balance_atomic
        : max,
    "1",
  );
  return (
    <TabPanel value="overview">
      <div className="flex flex-col gap-6">
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <StatTile
            label="Allocable treasury"
            value={usdcOrUnknown(chain.allocable)}
          />
          <StatTile
            label="Seeds due · 7 days"
            value={
              chain.forecast_known
                ? formatUsdcAmount(parseAtomic(chain.seeds_seven_days) ?? 0n)
                : "Unknown"
            }
            hint={
              !chain.forecast_known
                ? forecastReadError(chain)
                : BigInt(chain.minimum_top_up) > 0n
                  ? `${formatUsdcAmount(parseAtomic(chain.minimum_top_up) ?? 0n)} short`
                  : "Covered"
            }
          />
          <StatTile
            label="Held for open leagues"
            value={usdcOrUnknown(chain.held_open)}
          />
          <StatTile
            label="Signer"
            value={nativeBalance(chain)}
            hint={
              chain.signer.days_left == null
                ? "No recent operations"
                : `${chain.signer.days_left.toFixed(1)} days left`
            }
          />
        </div>
        <Card title="Signer runway">
          <div className="grid gap-4 sm:grid-cols-4">
            <p>
              <span className="block text-xs text-text-muted">Balance</span>
              {nativeBalance(chain)}
            </p>
            <p>
              <span className="block text-xs text-text-muted">
                Operations left
              </span>
              {chain.signer.operations_left ?? "—"}
            </p>
            <p>
              <span className="block text-xs text-text-muted">Empty date</span>
              {chain.signer.empty_at
                ? new Date(chain.signer.empty_at).toLocaleString()
                : chain.signer.days_left != null && chain.signer.days_left > 365
                  ? "More than a year"
                  : "—"}
            </p>
            <p>
              <span className="block text-xs text-text-muted">
                Operations/day
              </span>
              {chain.signer.operations_per_day.toFixed(2)}
            </p>
          </div>
          <div className="mt-6">
            <svg
              viewBox="0 0 700 170"
              className="h-44 w-full text-accent"
              role="img"
            >
              <title>14-day straight-line signer balance projection</title>
              <rect
                x="0"
                y="0"
                width="350"
                height="150"
                className="fill-warn/10"
              />
              <line x1="0" y1="150" x2="700" y2="150" className="stroke-line" />
              {chain.signer.projection.map((point, index) => {
                const y =
                  150 -
                  Number((BigInt(point.balance_atomic) * 140n) / BigInt(peak));
                return (
                  <circle
                    key={point.day}
                    cx={index * 50}
                    cy={y}
                    r="4"
                    className="fill-current"
                  />
                );
              })}
            </svg>
            <p className="text-xs text-text-muted">
              Shaded: 7-day alert window. Cost basis: {chain.signer.cost_basis}
            </p>
          </div>
          <DataTable
            className="mt-4"
            columns={signerOperationColumns}
            rows={chain.signer.operations}
            rowKey={(row) => row.name}
            minWidth="sm"
            label="Signer operations"
          />
          <Link
            className="mt-4 inline-block font-semibold text-accent hover:underline"
            to={`/chains/${encodeURIComponent(chain.key)}/ops/fund-signer`}
          >
            Fund signer
          </Link>
        </Card>
        <Card title="Treasury forecast estimate · next 7 days">
          <p className="mb-4 text-sm text-text-secondary">
            Estimate counts enabled schedule fires and open failed-fire retries;
            sponsorship gaps are excluded.
          </p>
          {!chain.forecast_known ? (
            <EmptyState
              title="Forecast unknown"
              description={forecastReadError(chain)}
            />
          ) : (
            <>
              <div className="mb-5 grid grid-cols-7 items-end gap-2">
                {Array.from({ length: 7 }, (_, day) => {
                  const date = new Date();
                  date.setDate(date.getDate() + day);
                  const amount = chain.forecast
                    .filter(
                      (row) =>
                        new Date(row.at).toDateString() === date.toDateString(),
                    )
                    .reduce((sum, row) => sum + BigInt(row.amount), 0n);
                  const max = BigInt(chain.seeds_seven_days || "0") || 1n;
                  const level = Number((amount * 8n) / max);
                  const heights = [
                    "h-2",
                    "h-4",
                    "h-6",
                    "h-8",
                    "h-10",
                    "h-12",
                    "h-14",
                    "h-16",
                    "h-20",
                  ];
                  return (
                    <div
                      key={date.toISOString()}
                      className="flex flex-col items-center gap-1"
                    >
                      <div
                        className={`w-full rounded-t bg-accent ${heights[Math.min(level, 8)]}`}
                      />
                      <span className="text-xs text-text-muted">
                        {date.toLocaleDateString(undefined, {
                          weekday: "short",
                        })}
                      </span>
                    </div>
                  );
                })}
              </div>
              {chain.forecast.length === 0 ? (
                <EmptyState
                  title="No seeds due"
                  description="No scheduled seed falls in the next 7 days."
                />
              ) : (
                <DataTable
                  columns={forecastColumns}
                  rows={chain.forecast}
                  rowKey={(row) => `${row.at}-${row.name}`}
                  minWidth="sm"
                  label="Treasury forecast"
                  rowClassName={(row) =>
                    row.uncovered ? "text-danger" : "text-text"
                  }
                />
              )}
            </>
          )}
        </Card>
        <Card title="Contract">
          <p className="text-sm text-text-secondary">
            Version <code>{chain.version ?? "unavailable"}</code>
          </p>
          <Badge
            className="mt-3"
            tone={
              chain.version_matches_deployment == null
                ? "warn"
                : chain.version_matches_deployment
                  ? "success"
                  : "danger"
            }
          >
            {chain.version_matches_deployment == null
              ? "Could not verify committed deployment"
              : chain.version_matches_deployment
                ? "Matches committed deployment"
                : "Differs from committed deployment"}
          </Badge>
        </Card>
      </div>
    </TabPanel>
  );
}

function Sponsorship({ chain }: { chain: AdminChainReport }) {
  return (
    <TabPanel value="sponsorship">
      <div className="flex flex-col gap-6">
        <StatTile
          label="Sponsorship gap"
          value={formatUsdcAmount(parseAtomic(chain.sponsorship_gap) ?? 0n)}
          hint="Paid from sponsor wallets, not the Gateway treasury"
        />
        <Card title="Sponsored leagues">
          {chain.sponsored_leagues.length === 0 ? (
            <EmptyState
              title="No sponsored leagues"
              description="Sponsored leagues appear here when a seed is requested."
            />
          ) : (
            <DataTable
              columns={sponsoredLeagueColumns(chain)}
              rows={chain.sponsored_leagues}
              rowKey={(league) => league.id}
              minWidth="md"
              label="Sponsored leagues"
            />
          )}
        </Card>
        <Card title="Enabled seeded schedules">
          {chain.schedules.length === 0 ? (
            <EmptyState
              title="No seeded schedules"
              description="Enabled schedules with a seed appear here."
            />
          ) : (
            <div className="flex flex-col gap-3">
              {chain.schedules.map((schedule) => (
                <div
                  key={schedule.id}
                  className="border-b border-line pb-3 last:border-0"
                >
                  <p className="font-semibold">
                    {schedule.name} ·{" "}
                    {formatUsdcAmount(parseAtomic(schedule.total) ?? 0n)}
                  </p>
                  <p className="text-sm text-text-secondary">
                    Seed {formatUsdcAmount(parseAtomic(schedule.seed) ?? 0n)} ·{" "}
                    {schedule.runs
                      .map((run) => new Date(run).toLocaleString())
                      .join(" · ")}
                  </p>
                </div>
              ))}
            </div>
          )}
        </Card>
      </div>
    </TabPanel>
  );
}

function Addresses({ chain }: { chain: AdminChainReport }) {
  return (
    <TabPanel value="addresses">
      <Card title="Live addresses and values">
        <DataTable
          columns={addressColumns(chain)}
          rows={chain.addresses}
          rowKey={(row) => row.role}
          minWidth="md"
          label="Chain addresses"
          density="roomy"
        />
      </Card>
    </TabPanel>
  );
}

function AddressCheck({
  check,
}: {
  check: AdminChainReport["addresses"][number]["check"];
}) {
  switch (check) {
    case "match":
      return <Badge tone="success">Matches committed</Badge>;
    case "mismatch":
      return <Badge tone="danger">Differs from committed</Badge>;
    case "read_failed":
      return <Badge tone="danger">Read failed</Badge>;
    case "unverified":
      return <Badge tone="warn">Unverified</Badge>;
  }
}

function CopyPayload({ label, value }: { label: string; value: string }) {
  return (
    <div className="mt-3 rounded bg-bg-deep p-3">
      <div className="flex items-center justify-between gap-3">
        <p className="font-semibold text-text">{label}</p>
        <Button
          variant="ghost"
          onClick={() => void navigator.clipboard.writeText(value)}
        >
          Copy
        </Button>
      </div>
      <pre className="mt-2 overflow-x-auto whitespace-pre-wrap break-all text-xs">
        <code>{value}</code>
      </pre>
    </div>
  );
}

function safeParameterValue(
  parameter: PreparedTransaction["parameters"][number],
): string {
  if (parameter.unit !== "usdc") return parameter.value;
  return `${formatAtomicInput(BigInt(parameter.value), 6)} USDC (${parameter.value} atomic)`;
}

function OperationGuide({
  title,
  signer,
  open,
  children,
  txs,
  chain,
  safeMode = "batch",
  developerRaw = true,
  solanaFeature = "custom instruction",
}: {
  title: string;
  signer: string;
  open: boolean;
  children: ReactNode;
  txs?: PreparedTransaction[];
  chain: AdminChainReport;
  safeMode?: "batch" | "individual" | "none";
  developerRaw?: boolean;
  solanaFeature?: "custom instruction" | "token send" | "upgrade" | "none";
}) {
  return (
    <details
      open={open}
      className="rounded-lg border border-line bg-surface p-4"
    >
      <summary className="cursor-pointer font-display text-lg font-semibold text-text">
        {title}
      </summary>
      <p className="mt-3 text-sm">
        <span className="font-semibold">Signer:</span> {signer}
      </p>
      {chain.family === "solana" && solanaFeature !== "none" ? (
        <div className="mt-3 text-sm text-text-secondary">
          <p className="font-semibold text-text">Squads guide</p>
          <ol className="mt-1 list-decimal pl-5">
            {solanaFeature === "upgrade" ? (
              <li>Open the vault and choose Programs › Upgrade.</li>
            ) : solanaFeature === "token send" ? (
              <li>
                Open the vault and choose Send for the SOL or token transfer.
              </li>
            ) : (
              <li>
                Open the vault transaction builder and add a custom instruction.
              </li>
            )}
            <li>
              A vault member enters and proposes the resolved payload below.
            </li>
            <li>
              The configured threshold reviews, approves, and executes it.
            </li>
          </ol>
        </div>
      ) : null}
      <div className="mt-3 text-sm text-text-secondary">{children}</div>
      {txs && chain.family === "evm" && safeMode !== "none" ? (
        <section className="mt-4 border-t border-line pt-4">
          <h3 className="font-display text-base font-semibold text-text">
            Safe Transaction Builder guide
          </h3>
          <ol className="mt-2 list-decimal pl-5 text-sm text-text-secondary">
            <li>Open the admin Safe, then Apps › Transaction Builder.</li>
            <li>
              Add the calls below in order. Enter each contract address, select
              the named method, or paste the shown ABI when Safe cannot load it.
            </li>
            <li>
              On Review, confirm the Safe, chain, call order, targets, field
              values, zero native value, and that every call is a normal call,
              never delegatecall. Only then propose for threshold approval.
            </li>
          </ol>
          {txs.map((tx, index) => (
            <div key={`${tx.to}-${tx.description}`} className="mt-3 text-sm">
              <p className="font-semibold text-text">
                {index + 1}. {tx.description}
              </p>
              <p>
                Contract <code>{tx.to}</code>
                {"; method "}
                <code>{tx.method}</code>
                {"; native value "}
                <code>{tx.value}</code>.
              </p>
              {tx.parameters.length > 0 ? (
                <dl className="mt-2 grid gap-1">
                  {tx.parameters.map((parameter) => (
                    <div key={`${tx.description}-${parameter.name}`}>
                      <dt className="font-semibold text-text">
                        <code>
                          {tx.method.split("(")[0]}.{parameter.name}
                        </code>{" "}
                        <span className="font-normal text-text-muted">
                          ({parameter.type})
                        </span>
                      </dt>
                      <dd>
                        <code>{safeParameterValue(parameter)}</code>
                      </dd>
                    </div>
                  ))}
                </dl>
              ) : (
                <p className="text-text-muted">This call has no parameters.</p>
              )}
              <CopyPayload label="ABI / method guidance" value={tx.abi} />
            </div>
          ))}
          {safeMode === "individual" ? (
            txs.map((tx) => (
              <CopyPayload
                key={`safe-${tx.to}-${tx.description}`}
                label={`${tx.description} — Safe Transaction Builder JSON`}
                value={safeTransactionBuilderJson(
                  chain.key.split(":")[1] ?? "8453",
                  [tx],
                )}
              />
            ))
          ) : (
            <CopyPayload
              label="Safe Transaction Builder JSON"
              value={safeTransactionBuilderJson(
                chain.key.split(":")[1] ?? "8453",
                txs,
              )}
            />
          )}
        </section>
      ) : null}
      {txs && chain.family === "evm" && developerRaw ? (
        <details className="mt-4 border-t border-line pt-3">
          <summary className="cursor-pointer font-semibold text-text">
            Developers: raw payloads
          </summary>
          {txs.map((tx) => (
            <div key={`raw-${tx.to}-${tx.description}`}>
              <CopyPayload
                label={`${tx.description} calldata`}
                value={tx.data}
              />
              <CopyPayload
                label={`${tx.description} cast command`}
                value={`cast send ${tx.to} ${tx.data} --value ${tx.value}`}
              />
            </div>
          ))}
        </details>
      ) : null}
    </details>
  );
}

const evmAddress = (value: string): value is `0x${string}` =>
  /^0x[0-9a-fA-F]{40}$/.test(value);
const hexData = (value: string): value is `0x${string}` =>
  /^0x(?:[0-9a-fA-F]{2})*$/.test(value);

/** Solana amounts are `u64` instruction arguments; a larger one cannot be encoded. */
function operatorUsdc(chain: AdminChainReport, text: string): bigint | null {
  return chain.family === "solana"
    ? parseDecimalAtomic(text, 6, U64_MAX)
    : parseUsdcDecimal(text);
}

function baseTargets(chain: AdminChainReport) {
  const gateway = roleAddress(chain, "Gateway proxy");
  const token = roleAddress(chain, "Payment token");
  return evmAddress(gateway) && evmAddress(token) ? { gateway, token } : null;
}

function SolanaAccounts({
  chain,
  rows,
}: {
  chain: AdminChainReport;
  rows: Array<
    | [string, string]
    | { name: string; address: string; signer: boolean; writable: boolean }
  >;
}) {
  const accounts = rows.map((row) =>
    Array.isArray(row)
      ? { name: row[0], address: row[1], signer: false, writable: false }
      : row,
  );
  accounts.push(
    {
      name: "event_authority",
      address: roleAddress(chain, "Event authority"),
      signer: false,
      writable: false,
    },
    {
      name: "program",
      address: roleAddress(chain, "Program ID"),
      signer: false,
      writable: false,
    },
  );
  return (
    <>
      <dl className="mt-3 grid gap-1">
        {accounts.map(({ name, address, signer, writable }) => (
          <div key={name} className="grid gap-1 sm:grid-cols-[10rem_1fr]">
            <dt className="font-semibold text-text">
              {name}
              <span className="block text-xs font-normal text-text-muted">
                signer: {signer ? "yes" : "no"}; writable:{" "}
                {writable ? "yes" : "no"}
              </span>
            </dt>
            <dd>
              <code className="break-all">
                {address || "Operator supplies this account"}
              </code>
            </dd>
          </div>
        ))}
      </dl>
      <CopyPayload
        label="Accounts in IDL order"
        value={accounts
          .map(
            (account, index) =>
              `${index + 1}. ${account.name}: ${account.address || "SUPPLY"} (signer=${account.signer}, writable=${account.writable})`,
          )
          .join("\n")}
      />
    </>
  );
}

function SolanaDeveloperRaw({
  name,
  args,
  data,
}: {
  name: string;
  args: string;
  data: string;
}) {
  return (
    <details className="mt-3 border-t border-line pt-3">
      <summary className="cursor-pointer font-semibold text-text">
        Developers: Anchor raw form
      </summary>
      <p className="mt-2">
        Anchor instruction <code>{name}</code>; args: {args}. The account list
        immediately above is in IDL order.
      </p>
      <CopyPayload label="Encoded instruction data" value={data} />
    </details>
  );
}

function TopUpOperation({
  chain,
  open,
}: {
  chain: AdminChainReport;
  open: boolean;
}) {
  const [amount, setAmount] = useState("");
  const atomic = operatorUsdc(chain, amount);
  const targets = baseTargets(chain);
  const txs =
    chain.family === "evm" && targets && atomic && atomic > 0n
      ? [prepareBaseTransfer(targets.token, targets.gateway, atomic)]
      : undefined;
  return (
    <OperationGuide
      title="Top up treasury"
      signer={chain.family === "evm" ? "Admin Safe" : "Squads vault"}
      open={open}
      txs={txs}
      chain={chain}
    >
      <Input
        label="Treasury top-up (USDC)"
        value={amount}
        onChange={(event) => setAmount(event.target.value)}
      />
      {atomic && atomic > 0n ? (
        <p className="mt-2 font-semibold text-text">
          Send {amount} USDC from the{" "}
          {chain.family === "evm"
            ? "Safe to the Gateway"
            : "funding wallet to the treasury"}
          .
        </p>
      ) : null}
      <p className="mt-2">Atomic units: {atomic?.toString() ?? "—"}</p>
      {chain.family === "solana" && atomic && atomic > 0n ? (
        <>
          <CopyPayload
            label="fund_treasury instruction data"
            value={encodeAnchorU64("fund_treasury", atomic)}
          />
          <SolanaAccounts
            chain={chain}
            rows={[
              {
                name: "config",
                address: roleAddress(chain, "Config PDA"),
                signer: false,
                writable: false,
              },
              {
                name: "payment_mint",
                address: roleAddress(chain, "Payment mint"),
                signer: false,
                writable: false,
              },
              { name: "source", address: "", signer: false, writable: true },
              {
                name: "treasury_vault",
                address: roleAddress(chain, "Treasury"),
                signer: false,
                writable: true,
              },
              { name: "funder", address: "", signer: true, writable: false },
              {
                name: "token_program",
                address: roleAddress(chain, "Token program"),
                signer: false,
                writable: false,
              },
            ]}
          />
          <SolanaDeveloperRaw
            name="fund_treasury"
            args={`amount: ${atomic.toString()} (u64)`}
            data={encodeAnchorU64("fund_treasury", atomic)}
          />
        </>
      ) : null}
    </OperationGuide>
  );
}

function SponsorOperation({
  chain,
  open,
}: {
  chain: AdminChainReport;
  open: boolean;
}) {
  const [params] = useSearchParams();
  const [amount, setAmount] = useState(() => {
    const linked = parseAtomic(params.get("amount"));
    return linked == null ? "" : formatAtomicInput(linked, 6);
  });
  const [league, setLeague] = useState(() => params.get("league") ?? "");
  const name = params.get("name") ?? `League #${league}`;
  const atomic = operatorUsdc(chain, amount);
  const leagueID = parseDecimalAtomic(league, 0);
  const targets = baseTargets(chain);
  const txs =
    chain.family === "evm" &&
    targets &&
    leagueID != null &&
    atomic &&
    atomic > 0n
      ? prepareBaseSponsor(targets.token, targets.gateway, leagueID, atomic)
      : undefined;
  const ready =
    atomic != null &&
    atomic > 0n &&
    (chain.family === "solana" ? league.length > 0 : leagueID != null);
  return (
    <OperationGuide
      title="Sponsor a league"
      signer={chain.family === "evm" ? "Admin Safe" : "Squads vault"}
      open={open}
      txs={txs}
      chain={chain}
    >
      <div className="mb-3 rounded border border-line p-3">
        <p>
          Live paused state:{" "}
          <strong>
            {chain.paused == null
              ? "unknown"
              : chain.paused
                ? "paused"
                : "not paused"}
          </strong>
          .
        </p>
        {chain.family === "evm" ? (
          <p className="mt-1">
            Contract conditions: the league is Active, uses Merkle settlement,
            is before <code>settlementEligibleAt</code> (enrollment end), and
            the Gateway is not paused.
          </p>
        ) : (
          <p className="mt-1">
            Program conditions: the league is Open, is before its funding
            deadline, and the program is not paused.
          </p>
        )}
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <Input
          label="Sponsor amount (USDC)"
          value={amount}
          onChange={(event) => setAmount(event.target.value)}
        />
        <Input
          label={chain.family === "evm" ? "League ID" : "League account"}
          value={league}
          onChange={(event) => setLeague(event.target.value)}
        />
      </div>
      {ready ? (
        <p className="mt-2 font-semibold text-text">
          Sponsor <code>{name}</code> with {amount} USDC. If the league is
          cancelled, you get it back.
        </p>
      ) : null}
      <p className="mt-2">Atomic units: {atomic?.toString() ?? "—"}</p>
      {chain.family === "solana" && ready && atomic ? (
        <>
          <CopyPayload
            label="sponsor_league instruction data"
            value={encodeAnchorU64("sponsor_league", atomic)}
          />
          <SolanaAccounts
            chain={chain}
            rows={[
              {
                name: "config",
                address: roleAddress(chain, "Config PDA"),
                signer: false,
                writable: false,
              },
              {
                name: "payment_mint",
                address: roleAddress(chain, "Payment mint"),
                signer: false,
                writable: false,
              },
              {
                name: "league",
                address: league,
                signer: false,
                writable: true,
              },
              {
                name: "league_vault",
                address: "",
                signer: false,
                writable: true,
              },
              { name: "source", address: "", signer: false, writable: true },
              { name: "sponsor", address: "", signer: true, writable: false },
              {
                name: "token_program",
                address: roleAddress(chain, "Token program"),
                signer: false,
                writable: false,
              },
            ]}
          />
          <SolanaDeveloperRaw
            name="sponsor_league"
            args={`amount: ${atomic.toString()} (u64)`}
            data={encodeAnchorU64("sponsor_league", atomic)}
          />
        </>
      ) : null}
    </OperationGuide>
  );
}

function FundSignerOperation({
  chain,
  open,
}: {
  chain: AdminChainReport;
  open: boolean;
}) {
  const decimals =
    chain.signer.decimals ?? (chain.family === "solana" ? 9 : 18);
  const [amount, setAmount] = useState(() =>
    formatAtomicInput(
      parseAtomic(chain.signer.top_up_30_days_atomic) ?? 0n,
      decimals,
    ),
  );
  const atomic = parseDecimalAtomic(
    amount,
    decimals,
    chain.family === "solana" ? U64_MAX : undefined,
  );
  const signer = chain.signer.address ?? "";
  return (
    <OperationGuide
      title="Fund signer"
      signer="Any funded wallet"
      open={open}
      chain={chain}
      safeMode="none"
      developerRaw={false}
      solanaFeature="token send"
    >
      <Input
        label={`Signer funding (${chain.signer.asset ?? "native token"})`}
        value={amount}
        onChange={(event) => setAmount(event.target.value)}
      />
      {atomic && atomic > 0n ? (
        <>
          <p className="mt-2 font-semibold text-text">
            Send {amount} {chain.signer.asset} to signer <code>{signer}</code>.
          </p>
          <p className="mt-2">
            This is not a multisig-only action. Any funded wallet can use its
            normal{" "}
            {chain.family === "solana"
              ? "Squads token send or wallet SOL send"
              : "ETH send"}{" "}
            flow.
          </p>
          <CopyPayload label="Recipient" value={signer} />
          <CopyPayload label="Atomic native amount" value={atomic.toString()} />
        </>
      ) : null}
      <p className="mt-2">
        Atomic units: {atomic?.toString() ?? "—"}. The initial value is the
        30-day top-up estimate.
      </p>
    </OperationGuide>
  );
}

function RentVaultOperation({
  chain,
  open,
}: {
  chain: AdminChainReport;
  open: boolean;
}) {
  const [amount, setAmount] = useState("");
  const atomic = parseDecimalAtomic(amount, 9, U64_MAX);
  return (
    <OperationGuide
      title="Fund rent vault"
      signer="Squads vault holding the maintainer or Config admin role"
      open={open}
      chain={chain}
    >
      <Input
        label="Rent funding (SOL)"
        value={amount}
        onChange={(event) => setAmount(event.target.value)}
      />
      {atomic && atomic > 0n ? (
        <>
          <p className="mt-2 font-semibold text-text">
            Send {amount} SOL from the authority wallet to the rent vault.
          </p>
          <CopyPayload
            label="fund_rent_vault instruction data"
            value={encodeAnchorU64("fund_rent_vault", atomic)}
          />
          <SolanaAccounts
            chain={chain}
            rows={[
              {
                name: "config",
                address: roleAddress(chain, "Config PDA"),
                signer: false,
                writable: false,
              },
              {
                name: "rent_vault",
                address: roleAddress(chain, "Rent vault"),
                signer: false,
                writable: true,
              },
              { name: "authority", address: "", signer: true, writable: true },
              {
                name: "system_program",
                address: roleAddress(chain, "System program"),
                signer: false,
                writable: false,
              },
            ]}
          />
          <SolanaDeveloperRaw
            name="fund_rent_vault"
            args={`lamports: ${atomic.toString()} (u64)`}
            data={encodeAnchorU64("fund_rent_vault", atomic)}
          />
        </>
      ) : null}
    </OperationGuide>
  );
}

function BaseUpgradeOperations({
  chain,
  open,
}: {
  chain: AdminChainReport;
  open: boolean;
}) {
  const targets = baseTargets(chain);
  const [implementation, setImplementation] = useState("");
  const [data, setData] = useState("0x");
  const proposal =
    targets && evmAddress(implementation) && hexData(data)
      ? [
          prepareGatewayCall(targets.gateway, {
            name: "proposeUpgrade",
            args: [implementation, data],
          }),
        ]
      : undefined;
  const pending = chain.pending_upgrade;
  const safe =
    targets &&
    pending?.data != null &&
    evmAddress(pending.implementation) &&
    hexData(pending.data)
      ? [
          prepareGatewayCall(targets.gateway, {
            name: "approveUpgrade",
            args: [pending.implementation, pending.data],
          }),
          prepareGatewayCall(targets.gateway, {
            name: "cancelUpgrade",
            args: [],
          }),
        ]
      : undefined;
  return (
    <>
      <OperationGuide
        title="Propose upgrade"
        signer="Maintainer EOA"
        open={open}
        txs={proposal}
        chain={chain}
        safeMode="none"
      >
        <div className="grid gap-3 sm:grid-cols-2">
          <Input
            label="New implementation"
            value={implementation}
            onChange={(event) => setImplementation(event.target.value)}
          />
          <Input
            label="Initialization data"
            value={data}
            onChange={(event) => setData(event.target.value)}
          />
        </div>
        <p className="mt-2">
          Submit the displayed calldata from the maintainer wallet. Do not
          import it as a Safe batch.
        </p>
      </OperationGuide>
      <OperationGuide
        title="Approve or cancel pending upgrade"
        signer="Admin Safe"
        open={open}
        txs={safe}
        chain={chain}
        safeMode="individual"
      >
        {pending ? (
          <p>
            Pending implementation <code>{pending.implementation}</code>. Data
            hash <code>{pending.data_hash}</code>.
            {pending.data == null
              ? " Exact proposal data is unavailable, so no approval transaction is prepared."
              : " Review the exact proposal data before approval."}
          </p>
        ) : (
          <p>No upgrade proposal exists.</p>
        )}
      </OperationGuide>
    </>
  );
}

function PauseOperation({
  chain,
  open,
}: {
  chain: AdminChainReport;
  open: boolean;
}) {
  const targets = baseTargets(chain);
  const txs =
    chain.family === "evm" && targets
      ? [
          prepareGatewayCall(targets.gateway, {
            name: chain.paused ? "unpause" : "pause",
            args: [],
          }),
        ]
      : undefined;
  return (
    <OperationGuide
      title="Pause or unpause"
      signer={
        chain.family === "evm"
          ? "Admin Safe (or maintainer EOA)"
          : "Squads vault holding the maintainer or Config admin role"
      }
      open={open}
      txs={txs}
      chain={chain}
    >
      {chain.family === "solana" ? (
        <>
          <CopyPayload
            label="set_paused instruction data"
            value={encodeAnchorBool("set_paused", !chain.paused)}
          />
          <SolanaAccounts
            chain={chain}
            rows={[
              {
                name: "config",
                address: roleAddress(chain, "Config PDA"),
                signer: false,
                writable: true,
              },
              { name: "authority", address: "", signer: true, writable: false },
            ]}
          />
          <SolanaDeveloperRaw
            name="set_paused"
            args={`paused: ${String(!chain.paused)} (bool)`}
            data={encodeAnchorBool("set_paused", !chain.paused)}
          />
        </>
      ) : (
        <p>Review the exact Gateway calldata below.</p>
      )}
    </OperationGuide>
  );
}

function RareBaseOperations({
  chain,
  open,
}: {
  chain: AdminChainReport;
  open: boolean;
}) {
  const targets = baseTargets(chain);
  const [price, setPrice] = useState("");
  const [feeRecipient, setFeeRecipient] = useState("");
  const [cancelLeague, setCancelLeague] = useState("");
  const [rescueToken, setRescueToken] = useState("");
  const [rescueTo, setRescueTo] = useState("");
  const [rescueAmount, setRescueAmount] = useState("");
  const priceAtomic = parseUsdcDecimal(price);
  const rescueAtomic = parseDecimalAtomic(rescueAmount, 0);
  const cancelID = parseDecimalAtomic(cancelLeague, 0);
  const txs: PreparedTransaction[] = [];
  if (targets && priceAtomic != null)
    txs.push(
      prepareGatewayCall(targets.gateway, {
        name: "setProPrice",
        args: [priceAtomic],
      }),
    );
  if (targets && evmAddress(feeRecipient))
    txs.push(
      prepareGatewayCall(targets.gateway, {
        name: "setFeeRecipient",
        args: [feeRecipient],
      }),
    );
  if (targets && cancelID != null)
    txs.push(
      prepareGatewayCall(targets.gateway, {
        name: "cancelLeague",
        args: [cancelID],
      }),
    );
  if (
    targets &&
    evmAddress(rescueToken) &&
    evmAddress(rescueTo) &&
    rescueAtomic &&
    rescueAtomic > 0n
  )
    txs.push(
      prepareGatewayCall(targets.gateway, {
        name: "rescueTokens",
        args: [rescueToken, rescueTo, rescueAtomic],
      }),
    );
  return (
    <OperationGuide
      title="Rare admin calls"
      signer="Safe or the role named by Gateway.sol"
      open={open}
      txs={txs.length ? txs : undefined}
      chain={chain}
      safeMode="individual"
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <div>
          <Input
            label="New PRO price (USDC)"
            value={price}
            onChange={(event) => setPrice(event.target.value)}
          />
          <p className="mt-1 text-xs text-text-muted">
            Maintainer or Admin Safe signs.
          </p>
        </div>
        <div>
          <Input
            label="New fee recipient"
            value={feeRecipient}
            onChange={(event) => setFeeRecipient(event.target.value)}
          />
          <p className="mt-1 text-xs text-text-muted">Admin Safe signs.</p>
        </div>
        <div>
          <Input
            label="League ID to cancel"
            value={cancelLeague}
            onChange={(event) => setCancelLeague(event.target.value)}
          />
          <p className="mt-1 text-xs text-text-muted">
            Maintainer or Admin Safe signs.
          </p>
        </div>
        <Input
          label="Rescue token"
          value={rescueToken}
          onChange={(event) => setRescueToken(event.target.value)}
        />
        <Input
          label="Rescue destination"
          value={rescueTo}
          onChange={(event) => setRescueTo(event.target.value)}
        />
        <Input
          label="Rescue amount (atomic units)"
          value={rescueAmount}
          onChange={(event) => setRescueAmount(event.target.value)}
        />
      </div>
      {rescueAtomic &&
      rescueAtomic > 0n &&
      evmAddress(rescueToken) &&
      evmAddress(rescueTo) ? (
        <p className="mt-2 font-semibold text-text">
          Rescue {rescueAmount} atomic units from <code>{rescueToken}</code> to{" "}
          <code>{rescueTo}</code>.
        </p>
      ) : null}
      <p className="mt-2">
        Each call stays empty until you enter that call's inputs. The Admin Safe
        signs <code>rescueTokens</code>.
      </p>
    </OperationGuide>
  );
}

function SolanaUpgrade({
  chain,
  open,
}: {
  chain: AdminChainReport;
  open: boolean;
}) {
  return (
    <OperationGuide
      title="Upgrade"
      signer="Squads upgrade authority"
      open={open}
      chain={chain}
      solanaFeature="upgrade"
    >
      <ol className="list-decimal pl-5">
        <li>Build and verify the program.</li>
        <li>Write the program bytes to an upgrade buffer.</li>
        <li>Set the buffer authority to the Squads vault.</li>
        <li>
          Create the Squads upgrade transaction with the program, program data,
          buffer, spill, and loader accounts.
        </li>
        <li>
          Approve to threshold, execute, then verify program data and authority.
        </li>
      </ol>
      <dl className="mt-3 grid gap-1">
        <div>
          <dt className="font-semibold text-text">program</dt>
          <dd>
            <code>{roleAddress(chain, "Program ID")}</code>
          </dd>
        </div>
        <div>
          <dt className="font-semibold text-text">program_data</dt>
          <dd>
            <code>{roleAddress(chain, "Program data")}</code>
          </dd>
        </div>
        <div>
          <dt className="font-semibold text-text">authority</dt>
          <dd>
            <code>{roleAddress(chain, "Upgrade authority")}</code>
          </dd>
        </div>
        <div>
          <dt className="font-semibold text-text">buffer, spill, loader</dt>
          <dd>
            Resolve these accounts from the verified buffer and
            upgradeable-loader transaction.
          </dd>
        </div>
      </dl>
      <CopyPayload
        label="Programs > Upgrade account review"
        value={[
          `program: ${roleAddress(chain, "Program ID")} (signer=false, writable=true)`,
          `program_data: ${roleAddress(chain, "Program data")} (signer=false, writable=true)`,
          "buffer: SUPPLY VERIFIED BUFFER (signer=false, writable=true)",
          "spill: SUPPLY SQUADS-CONTROLLED SPILL ACCOUNT (signer=false, writable=true)",
          `authority: ${roleAddress(chain, "Upgrade authority")} (Squads vault signs)`,
          "loader: BPFLoaderUpgradeab1e11111111111111111111111 (signer=false, writable=false)",
        ].join("\n")}
      />
    </OperationGuide>
  );
}

function SolanaRareOperations({
  chain,
  open,
}: {
  chain: AdminChainReport;
  open: boolean;
}) {
  const [price, setPrice] = useState("");
  const [withdraw, setWithdraw] = useState("");
  const [league, setLeague] = useState("");
  const priceAtomic = parseDecimalAtomic(price, 6, U64_MAX);
  const withdrawAtomic = parseDecimalAtomic(withdraw, 9, U64_MAX);
  const common = [
    {
      name: "config",
      address: roleAddress(chain, "Config PDA"),
      signer: false,
      writable: true,
    },
    { name: "authority", address: "", signer: true, writable: false },
  ];
  return (
    <OperationGuide
      title="Rare admin calls"
      signer="Config admin or maintainer, as the IDL specifies"
      open={open}
      chain={chain}
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <Input
          label="New PRO price (USDC)"
          value={price}
          onChange={(event) => setPrice(event.target.value)}
        />
        <Input
          label="Rent withdrawal (SOL)"
          value={withdraw}
          onChange={(event) => setWithdraw(event.target.value)}
        />
        <Input
          label="League account to cancel"
          value={league}
          onChange={(event) => setLeague(event.target.value)}
        />
      </div>
      {priceAtomic != null ? (
        <>
          <CopyPayload
            label="set_pro_price instruction data"
            value={encodeAnchorU64("set_pro_price", priceAtomic)}
          />
          <SolanaAccounts chain={chain} rows={common} />
          <SolanaDeveloperRaw
            name="set_pro_price"
            args={`price: ${priceAtomic.toString()} (u64)`}
            data={encodeAnchorU64("set_pro_price", priceAtomic)}
          />
        </>
      ) : null}
      {withdrawAtomic != null ? (
        <>
          <CopyPayload
            label="withdraw_rent_vault instruction data"
            value={encodeAnchorU64("withdraw_rent_vault", withdrawAtomic)}
          />
          <SolanaAccounts
            chain={chain}
            rows={[
              {
                name: "config",
                address: roleAddress(chain, "Config PDA"),
                signer: false,
                writable: false,
              },
              {
                name: "rent_vault",
                address: roleAddress(chain, "Rent vault"),
                signer: false,
                writable: true,
              },
              {
                name: "destination",
                address: "",
                signer: false,
                writable: true,
              },
              { name: "authority", address: "", signer: true, writable: false },
              {
                name: "system_program",
                address: roleAddress(chain, "System program"),
                signer: false,
                writable: false,
              },
            ]}
          />
          <SolanaDeveloperRaw
            name="withdraw_rent_vault"
            args={`lamports: ${withdrawAtomic.toString()} (u64)`}
            data={encodeAnchorU64("withdraw_rent_vault", withdrawAtomic)}
          />
        </>
      ) : null}
      {league ? (
        <>
          <CopyPayload
            label="cancel_league instruction data"
            value={anchorDiscriminator("cancel_league")}
          />
          <SolanaAccounts
            chain={chain}
            rows={[
              {
                name: "config",
                address: roleAddress(chain, "Config PDA"),
                signer: false,
                writable: false,
              },
              {
                name: "league",
                address: league,
                signer: false,
                writable: true,
              },
              { name: "authority", address: "", signer: true, writable: false },
            ]}
          />
          <SolanaDeveloperRaw
            name="cancel_league"
            args="none"
            data={anchorDiscriminator("cancel_league")}
          />
        </>
      ) : null}
      <p className="mt-3">
        <code>set_roles</code> uses the Config and authority accounts. Its
        arguments are admin, maintainer, settlement authority, and voucher
        signer, in IDL order.
      </p>
      <SolanaAccounts chain={chain} rows={common} />
    </OperationGuide>
  );
}

function Operations({
  chain,
  selected,
}: {
  chain: AdminChainReport;
  selected?: string;
}) {
  return (
    <TabPanel value="operations">
      <div className="flex flex-col gap-4">
        <Card>
          <p className="text-sm text-text-secondary">
            This read-only page shows transaction guides and copyable payloads.
            It never connects to a wallet, proposes or submits a transaction, or
            asks an operator wallet to sign. The backend key never spends.
          </p>
        </Card>
        <TopUpOperation chain={chain} open={selected === "top-up-treasury"} />
        <SponsorOperation chain={chain} open={selected === "sponsor-league"} />
        <FundSignerOperation chain={chain} open={selected === "fund-signer"} />
        {chain.family === "solana" ? (
          <RentVaultOperation
            chain={chain}
            open={selected === "fund-rent-vault"}
          />
        ) : null}
        {chain.family === "evm" ? (
          <BaseUpgradeOperations chain={chain} open={selected === "upgrade"} />
        ) : (
          <SolanaUpgrade chain={chain} open={selected === "upgrade"} />
        )}
        <PauseOperation chain={chain} open={selected === "pause"} />
        {chain.family === "evm" ? (
          <RareBaseOperations chain={chain} open={selected === "rare-admin"} />
        ) : (
          <SolanaRareOperations
            chain={chain}
            open={selected === "rare-admin"}
          />
        )}
      </div>
    </TabPanel>
  );
}

export function ChainDetailPage() {
  const { chainKey = "", op } = useParams();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const query = useQuery(chainDetailQuery(chainKey));
  const selected: DetailTab = op
    ? "operations"
    : (params.get("tab") as DetailTab) || "overview";
  if (query.isPending) return <Skeleton className="h-96 w-full" />;
  if (query.isError)
    return (
      <ErrorState
        message={`Chain failed to load: ${query.error.message}`}
        onRetry={() => void query.refetch()}
      />
    );
  const chain = query.data;
  return (
    <div className="flex flex-col gap-6">
      <header>
        <Link className="text-sm text-accent hover:underline" to="/chains">
          ← All chains
        </Link>
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <h1 className="font-display text-3xl font-bold text-text">
            {chain.name}
          </h1>
          <Badge dot tone={statusTone(chain)}>
            {chain.status}
          </Badge>
          {chain.paused ? <Badge tone="warn">paused</Badge> : null}
        </div>
        <p className="mt-1 text-sm text-text-secondary">
          {chain.key} ·{" "}
          {chain.version ? (
            <ExplorerLink
              template={chain.explorer_address}
              address={chain.version}
            />
          ) : null}{" "}
          ·{" "}
          <a
            className="text-accent hover:underline"
            href={chain.multisig_url}
            target="_blank"
            rel="noreferrer"
          >
            {chain.multisig_label}
          </a>
        </p>
      </header>
      <Tabs
        items={tabs}
        value={selected}
        label="Chain detail"
        onChange={(tab) =>
          void navigate(
            tab === "overview"
              ? `/chains/${encodeURIComponent(chain.key)}`
              : `/chains/${encodeURIComponent(chain.key)}?tab=${tab}`,
          )
        }
      />
      {selected === "overview" ? (
        <Overview chain={chain} />
      ) : selected === "sponsorship" ? (
        <Sponsorship chain={chain} />
      ) : selected === "addresses" ? (
        <Addresses chain={chain} />
      ) : (
        <Operations chain={chain} selected={op} />
      )}
    </div>
  );
}
