import { ErrorState, Select, Skeleton } from "@leaguefun/ui";
import { useQuery } from "@tanstack/react-query";
import { deploymentLabel } from "../lib/chains";
import { deploymentsQuery } from "../lib/queries";

export interface DeploymentSelectProps {
  /** Undefined is the default deployment. */
  value: string | undefined;
  onChange: (id: string | undefined) => void;
  /** A schedule's deployment is fixed at create (docs/DECISIONS.md 2026-09-23 #11). */
  readOnly?: boolean;
  hint: string;
}

/** The deployment a new league or schedule is created on. */
export function DeploymentSelect({
  value,
  onChange,
  readOnly = false,
  hint,
}: DeploymentSelectProps) {
  const deployments = useQuery(deploymentsQuery());
  if (deployments.isPending) {
    return <Skeleton className="h-12 w-full" />;
  }
  if (deployments.isError) {
    return (
      <ErrorState
        message={`Chains failed to load: ${deployments.error.message}`}
        onRetry={() => void deployments.refetch()}
      />
    );
  }
  const rows = deployments.data.deployments;
  if (rows.length === 0) {
    return (
      <p className="text-sm text-text-secondary">No chains are configured.</p>
    );
  }
  const selected = value ?? rows.find((row) => row.default)?.id ?? "";
  return (
    <Select
      label="Chain"
      value={selected}
      disabled={readOnly}
      hint={hint}
      options={rows.map((row) => ({
        value: row.id,
        label: row.schedulable
          ? deploymentLabel(row, rows)
          : `${deploymentLabel(row, rows)} (not available on this server)`,
        disabled: !row.schedulable,
      }))}
      onChange={(event) =>
        onChange(event.target.value === "" ? undefined : event.target.value)
      }
    />
  );
}
