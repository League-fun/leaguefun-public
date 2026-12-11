/**
 * The captain crown.
 *
 * Its own file rather than living inside `DraftTeamPanel`: the draft screen
 * and `LeagueDetailPage`'s Team tab both wear it, and a one-glyph SVG must not
 * pull a sibling panel's module graph into a route that wants only the crown.
 */
export function Crown() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 30 17"
      fill="currentColor"
      className="-translate-x-1/2 absolute -top-4 left-1/2 h-[14px] w-[25px] text-accent sm:-top-5 sm:h-[17px] sm:w-[30px]"
    >
      <path d="M15.0078 0.0195312L21.5166 8.72559L30 5.68555L25.2598 16.667H4.74023L0 5.68555L8.4834 8.72559L14.9932 0.0195312V0L15 0.00976562L15.0078 0V0.0195312Z" />
    </svg>
  );
}
