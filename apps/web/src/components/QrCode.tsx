import { useMemo } from "react";
import { encode } from "uqr";

/**
 * A QR code rendered as inline SVG, for the deposit screen.
 *
 * `uqr` encodes locally, so the wallet address never reaches a third-party QR
 * service and the code works offline.
 *
 * Scanners need dark modules on a light ground, so on this dark theme the
 * panel is inverted: `bg-text` under `text-bg-deep`. The quiet zone the QR
 * spec requires is the panel's padding.
 */
export function QrCode({ value, label }: { value: string; label: string }) {
  const { size, path } = useMemo(() => {
    const qr = encode(value, { ecc: "M", border: 0 });
    // One path element for every dark module: one fill, cheap to render.
    let d = "";
    for (let y = 0; y < qr.size; y++) {
      const row = qr.data[y];
      if (!row) continue;
      for (let x = 0; x < qr.size; x++) {
        if (row[x]) d += `M${x} ${y}h1v1h-1z`;
      }
    }
    return { size: qr.size, path: d };
  }, [value]);

  return (
    <div className="inline-block rounded-md bg-text p-3">
      <svg
        role="img"
        aria-label={label}
        viewBox={`0 0 ${size} ${size}`}
        className="block size-40 text-bg-deep"
        shapeRendering="crispEdges"
      >
        <path d={path} fill="currentColor" />
      </svg>
    </div>
  );
}
