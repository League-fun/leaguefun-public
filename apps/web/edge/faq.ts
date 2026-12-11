/**
 * The landing page FAQ. The page renders it, and the edge publishes it as
 * `FAQPage` structured data, so the two cannot disagree. Import-free for the
 * same reason as `brand.ts`: the browser bundle and the Pages Function both
 * read it.
 *
 * It promises no fee amounts and no cadence: the league cards show the real
 * fees and countdowns, and the tiers are an open product question
 * (docs/PRODUCT.md §11.1).
 */
export const FAQS: ReadonlyArray<{ question: string; answer: string }> = [
  {
    question: "How do I join a league?",
    answer:
      "Sign in at league.fun and you are a couple of clicks away. Scheduled leagues open in waves across three entry tiers (Bronze, Silver and Gold), and you can create a private league with its own entry fee for your friends.",
  },
  {
    question: "How is my team scored?",
    answer:
      "Each of your five starters scores its price change, from the league start or from when you swap it in. A coin you pick Down scores the inverse of its price change. Your captain counts double, for gains and for losses.",
  },
  {
    question: "How are prize pools managed?",
    answer:
      "Prize pools are held onchain by smart contracts. The team has no control over your funds: entry fees are paid in USDC, and winners claim directly from the contract.",
  },
  {
    question: "Which chains are supported?",
    answer:
      "League.fun runs on Base and Solana. Each league lives on one chain, and its entry fee and prizes are USDC on that chain. Every league card shows its chain.",
  },
  {
    question: "Who is behind League.fun?",
    answer:
      "League.fun's team has over two decades of cumulative experience in Blockchain, working for some of its biggest entities, both centralized and decentralized. It also includes some of the spaces most renowned builders as advisors, and some of crypto's finest as investors and partners.",
  },
];
