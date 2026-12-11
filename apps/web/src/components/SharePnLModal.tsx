import { type SharePnLCard, sharePnlFilename } from "@leaguefun/core";
import { Button, cx, Modal, Skeleton, useToast } from "@leaguefun/ui";
import { useEffect, useRef, useState } from "react";
import {
  canvasToPngBlob,
  PNL_CARD_HEIGHT,
  PNL_CARD_WIDTH,
  type PnlCardViewer,
  renderSharePnlCard,
} from "../lib/pnlCard";

/**
 * Share a finished league's result as a downloadable PnL card. The numbers are
 * core's `buildSharePnLCard`, the drawing is `../lib/pnlCard`; this component
 * owns the modal chrome and the save/share actions.
 *
 * The `<canvas>` is both the live preview and the export source, so a share
 * can never look different from what the player saw before tapping it.
 */
export interface SharePnLModalProps {
  open: boolean;
  onClose: () => void;
  /** The card to share. The modal renders nothing while this is null. */
  card: SharePnLCard | null;
  viewer?: PnlCardViewer | null;
}

type ActionState = "idle" | "saving" | "sharing";

function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

export function SharePnLModal({
  open,
  onClose,
  card,
  viewer,
}: SharePnLModalProps) {
  const { toast } = useToast();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [ready, setReady] = useState(false);
  const [renderError, setRenderError] = useState(false);
  const [action, setAction] = useState<ActionState>("idle");

  // An image decode and a 2D-context paint are DOM lifecycle, not server
  // state, so invariant 4 does not apply.
  useEffect(() => {
    if (!open || !card) return;
    const canvas = canvasRef.current;
    if (!canvas) return;

    let cancelled = false;
    setReady(false);
    setRenderError(false);

    renderSharePnlCard(canvas, card, viewer ?? undefined)
      .then(() => {
        if (!cancelled) setReady(true);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        console.error("[SharePnLModal] render failed:", error);
        setRenderError(true);
      });

    return () => {
      cancelled = true;
    };
  }, [open, card, viewer]);

  useEffect(() => {
    if (!open) setAction("idle");
  }, [open]);

  if (!open || !card) return null;

  const filename = sharePnlFilename(card.leagueName);
  const isBusy = action !== "idle";

  const exportImage = async (
    onBlob: (blob: Blob, file: File) => Promise<void>,
    busyState: ActionState,
  ): Promise<void> => {
    const canvas = canvasRef.current;
    if (!canvas || !ready) return;
    setAction(busyState);
    try {
      const blob = await canvasToPngBlob(canvas);
      const file = new File([blob], filename, { type: "image/png" });
      await onBlob(blob, file);
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        // The share sheet was dismissed — not a failure worth a toast.
        return;
      }
      console.error("[SharePnLModal] export failed:", error);
      toast({
        message: "Couldn't export the share card. Try again.",
        tone: "error",
      });
    } finally {
      setAction("idle");
    }
  };

  const handleSave = () =>
    void exportImage(async (blob) => {
      downloadBlob(blob, filename);
      toast({ message: "Image downloaded.", tone: "success" });
    }, "saving");

  const handleShare = () =>
    void exportImage(async (blob, file) => {
      const canShareFile =
        typeof navigator !== "undefined" &&
        typeof navigator.share === "function" &&
        (typeof navigator.canShare !== "function" ||
          navigator.canShare({ files: [file] }));

      if (canShareFile) {
        await navigator.share({
          title: `${card.leagueName} PnL card`,
          text: `My League.fun results from ${card.leagueName}`,
          files: [file],
        });
        return;
      }

      downloadBlob(blob, filename);
      toast({
        message: "Sharing isn't supported here — downloaded instead.",
      });
    }, "sharing");

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Share your results"
      description={card.leagueName}
      footer={
        renderError ? null : (
          <div className="flex w-full gap-2">
            <Button
              variant="ghost"
              fullWidth
              onClick={handleSave}
              disabled={!ready || isBusy}
              loading={action === "saving"}
            >
              Save image
            </Button>
            <Button
              fullWidth
              onClick={handleShare}
              disabled={!ready || isBusy}
              loading={action === "sharing"}
            >
              Share
            </Button>
          </div>
        )
      }
    >
      <div className="flex flex-col items-center gap-3">
        {renderError ? (
          <p role="alert" className="text-sm text-danger">
            Couldn't build the share card. Close and try again.
          </p>
        ) : (
          <div className="relative w-full">
            {!ready ? (
              <Skeleton className="aspect-[3/2] w-full" shape="md" />
            ) : null}
            <canvas
              ref={canvasRef}
              width={PNL_CARD_WIDTH}
              height={PNL_CARD_HEIGHT}
              aria-label={`Share card preview for ${card.leagueName}`}
              className={cx(
                "h-auto w-full rounded-md border border-line",
                !ready && "hidden",
              )}
            />
          </div>
        )}
      </div>
    </Modal>
  );
}
