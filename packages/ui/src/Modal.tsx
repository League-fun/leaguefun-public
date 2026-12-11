import type { ReactNode } from "react";
import { Sheet } from "./Sheet";

/**
 * Modal — a centered dialog at every breakpoint. A thin wrapper over Sheet
 * rather than a second implementation, because the focus trap, Escape, scroll
 * lock and scrim semantics must not exist twice (invariant 6). Placement is
 * the only difference.
 *
 * Reach for Modal only when the content should not be thumb-anchored on
 * mobile, such as a destructive confirm. Otherwise prefer Sheet: on a phone, a
 * thumb lives at the bottom of the screen.
 */
export interface ModalProps {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  description?: string;
  children: ReactNode;
  footer?: ReactNode;
  /** See `SheetProps.glass` — the translucent gradient panel, opt-in. */
  glass?: boolean;
  /** See `SheetProps.wide`. */
  wide?: boolean;
}

export function Modal(props: ModalProps) {
  return <Sheet {...props} placement="center" />;
}
