const sizeClasses = {
  sm: "size-4 border-2",
  md: "size-6 border-2",
  lg: "size-10 border-4",
} as const;

export interface SpinnerProps {
  size?: keyof typeof sizeClasses;
  /** Accessible label; the spinner announces itself as a status region. */
  label?: string;
}

export function Spinner({ size = "md", label = "Loading" }: SpinnerProps) {
  return (
    <span role="status" aria-label={label} className="inline-flex">
      <span
        aria-hidden="true"
        className={`inline-block animate-spin rounded-full border-solid border-accent border-t-transparent ${sizeClasses[size]}`}
      />
    </span>
  );
}
