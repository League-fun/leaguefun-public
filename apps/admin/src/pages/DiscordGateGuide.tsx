export function DiscordGateGuide({ id }: { id: string }) {
  return (
    <section
      id={id}
      aria-label="Discord gate guide"
      className="flex flex-col gap-3 rounded-md bg-surface-raised p-3 text-xs text-text-secondary"
    >
      <div className="flex flex-col gap-1.5">
        <p className="text-sm font-semibold text-text">Set up the gate</p>
        <ol className="flex list-decimal flex-col gap-1.5 pl-4">
          <li>
            Select Invite bot. Discord opens in a new tab. Choose the
            community's server and approve. You need Manage Server on that
            server.
          </li>
          <li>
            Come back to this tab. The server list reloads. If the server is
            missing, select Refresh servers.
          </li>
          <li>Turn on the gate and choose the server.</li>
          <li>
            Keep Any member checked to admit every member. Check roles to admit
            only members with any one of them. Discord-managed roles, such as
            bot roles, are not listed.
          </li>
          <li>
            Choose a post channel. The bot posts the league card, round updates,
            the result, and a cancellation notice there. The list shows only
            channels where the bot can post. With no channel, the bot posts
            nothing.
          </li>
        </ol>
      </div>
      <div className="flex flex-col gap-1.5">
        <p className="text-sm font-semibold text-text">What a player needs</p>
        <ul className="flex list-disc flex-col gap-1.5 pl-4">
          <li>A Discord account linked on their League.fun profile.</li>
          <li>
            Membership of the server, and one of the checked roles. A player
            outside the server gets a link to join it.
          </li>
          <li>
            A Discord account older than the minimum age, 30 days by default.
          </li>
          <li>
            One entry per Discord account, also when it links to a second
            League.fun account.
          </li>
        </ul>
      </div>
      <p>
        A gated league creates no wave, does not count toward streaks, and sends
        no push or Telegram announcement. Turn on Unlisted to keep it off the
        public league list as well.
      </p>
    </section>
  );
}
