#![allow(unexpected_cfgs)]

use crate::program::LeaguefunSolana;
use anchor_lang::prelude::*;
use anchor_lang::solana_program::instruction::{get_stack_height, TRANSACTION_LEVEL_STACK_HEIGHT};
use anchor_spl::{
    associated_token::AssociatedToken,
    token::{self, Mint, Token, TokenAccount, TransferChecked},
};
use solana_instructions_sysvar::{
    load_current_index_checked, load_instruction_at_checked, ID as INSTRUCTIONS_SYSVAR_ID,
};

pub mod merkle;

// mainnet wins over devnet, so clippy's --all-features build has one ID.
// deploy-cluster.ts refuses an IDL whose address is not its cluster's program.
#[cfg(not(any(feature = "devnet", feature = "mainnet")))]
declare_id!("3WTypo2uYrwMHJ5yFFwUPX6T25n39PwNwke7pz22P4Ut");
#[cfg(all(feature = "devnet", not(feature = "mainnet")))]
declare_id!("14aKXLZPBrERsSfodNeXaotiYgTsjh8zC2PFDVkJ5FCV");
#[cfg(feature = "mainnet")]
declare_id!("LFunTf3nJjdBJDLaLTVX8uWYanRq2MstKDfhAvf78Wd");

const CONFIG_SEED: &[u8] = b"config";
const LEAGUE_SEED: &[u8] = b"league";
const CLAIM_PAGE_SEED: &[u8] = b"claims";
// The rent vault is a system-owned address of this program per Config. It pays
// the rent of the accounts that vouchered creates, joins, and claims open
// (docs/DECISIONS.md 2026-09-23 #8).
const RENT_VAULT_SEED: &[u8] = b"rent_vault";
// Referral shares sit in one Config-owned token account until each referrer
// claims its per-referrer balance (docs/DECISIONS.md 2026-09-23 #10).
const REFERRAL_VAULT_SEED: &[u8] = b"referral_vault";
const REFERRAL_BALANCE_SEED: &[u8] = b"referral";
// Equals Gateway.sol's MAX_REFERRAL_BPS: at most half of the protocol fee.
const MAX_REFERRAL_BPS: u16 = 5_000;
const CONFIG_ACCOUNT_VERSION: u8 = 1;
const ACCOUNT_VERSION: u8 = 1;
const CLAIM_PAGE_BYTES: usize = 1_024;
const CLAIM_PAGE_BITS: u64 = 8 * CLAIM_PAGE_BYTES as u64;
const BASIS_POINTS_DENOMINATOR: u16 = 10_000;
const PROTOCOL_FEE_BPS: u16 = 500;
const AUTHORIZATION_TAG: [u8; 32] = *b"league.fun/authorization/v4\0\0\0\0\0";
const AUTHORIZATION_VERSION: u8 = 4;
const CREATE_OPERATION: u8 = 1;
const JOIN_OPERATION: u8 = 2;
// keccak256("league.fun/settlement/deployment-domain/v1"); the server derives
// the same domain for the voucher messages.
const DEPLOYMENT_DOMAIN_TAG: [u8; 32] = [
    0x83, 0x07, 0xd8, 0x80, 0xfb, 0xe6, 0xbb, 0xf8, 0xc8, 0x37, 0x95, 0xbb, 0x3f, 0x2a, 0xc0, 0x8c,
    0x40, 0xc0, 0x11, 0x0c, 0x61, 0xeb, 0x59, 0x33, 0x0b, 0x8f, 0xa3, 0x16, 0x37, 0x98, 0x73, 0x37,
];
const DEPLOYMENT_DOMAIN_VERSION: u8 = 1;
const SOLANA_FAMILY: u8 = 2;
const ED25519_HEADER_LEN: usize = 16;
const ED25519_SIGNATURE_LEN: usize = 64;
const ED25519_PUBLIC_KEY_LEN: usize = 32;
const PAYMENT_DECIMALS: u8 = 6;
const ED25519_PROGRAM_ID: Pubkey = pubkey!("Ed25519SigVerify111111111111111111111111111");

#[program]
pub mod leaguefun_solana {
    use super::*;

    pub fn initialize_config(
        ctx: Context<InitializeConfig>,
        args: InitializeConfigArgs,
    ) -> Result<()> {
        require!(
            args.protocol_fee_bps == PROTOCOL_FEE_BPS,
            LeaguefunError::InvalidProtocolFee
        );
        require!(
            args.voucher_signer != [0; 32],
            LeaguefunError::InvalidVoucherSigner
        );
        require!(
            args.network_genesis_hash != [0; 32],
            LeaguefunError::InvalidNetworkIdentity
        );
        require!(
            ctx.accounts.payment_mint.decimals == PAYMENT_DECIMALS,
            LeaguefunError::InvalidPaymentDecimals
        );
        require_keys_neq!(args.maintainer, Pubkey::default());
        require_keys_neq!(args.settlement_authority, Pubkey::default());
        require_keys_neq!(args.fee_recipient, Pubkey::default());

        let config = &mut ctx.accounts.config;
        config.version = CONFIG_ACCOUNT_VERSION;
        config.config_id = args.config_id;
        config.network_genesis_hash = args.network_genesis_hash;
        config.deployment_domain =
            deployment_domain(&args.network_genesis_hash, &crate::ID, &config.key());
        config.admin = ctx.accounts.authority.key();
        config.maintainer = args.maintainer;
        config.settlement_authority = args.settlement_authority;
        config.voucher_signer = args.voucher_signer;
        config.payment_mint = ctx.accounts.payment_mint.key();
        config.fee_recipient = args.fee_recipient;
        config.protocol_fee_bps = args.protocol_fee_bps;
        config.payment_decimals = ctx.accounts.payment_mint.decimals;
        config.paused = false;
        config.bump = ctx.bumps.config;
        config.pro_price = 0;
        Ok(())
    }

    pub fn set_pro_price(ctx: Context<ManageConfig>, price: u64) -> Result<()> {
        require_admin_or_maintainer(&ctx.accounts.config, ctx.accounts.authority.key())?;
        let previous = ctx.accounts.config.pro_price;
        ctx.accounts.config.pro_price = price;
        emit_cpi!(ProPriceChanged {
            config: ctx.accounts.config.key(),
            previous,
            price,
        });
        Ok(())
    }

    /// Pays the PRO price to the fee recipient. The server grants PRO to the
    /// buyer from the finalized event (docs/DECISIONS.md 2026-09-23 #3).
    pub fn buy_pro(ctx: Context<BuyPro>, amount: u64) -> Result<()> {
        require_not_paused(&ctx.accounts.config)?;
        // A zero price would grant PRO for free before an operator sets one.
        require!(
            ctx.accounts.config.pro_price > 0 && amount == ctx.accounts.config.pro_price,
            LeaguefunError::InvalidProAmount
        );
        transfer_checked(
            &ctx.accounts.token_program,
            &ctx.accounts.source,
            &ctx.accounts.payment_mint,
            &ctx.accounts.fee_destination,
            &ctx.accounts.buyer.to_account_info(),
            amount,
            ctx.accounts.config.payment_decimals,
            None,
        )?;
        emit_cpi!(ProBought {
            config: ctx.accounts.config.key(),
            buyer: ctx.accounts.buyer.key(),
            amount,
        });
        Ok(())
    }

    /// Pays the referrer's whole balance, as Gateway.claimReferral does.
    pub fn claim_referral(ctx: Context<ClaimReferral>) -> Result<()> {
        require_not_paused(&ctx.accounts.config)?;
        let amount = ctx.accounts.referral_balance.claimable;
        require!(amount > 0, LeaguefunError::NothingToClaim);
        ctx.accounts.referral_balance.claimable = 0;
        let config_id = ctx.accounts.config.config_id;
        let bump = [ctx.accounts.config.bump];
        let signer_seeds: &[&[u8]] = &[CONFIG_SEED, config_id.as_ref(), bump.as_ref()];
        transfer_checked(
            &ctx.accounts.token_program,
            ctx.accounts.referral_vault.as_ref(),
            &ctx.accounts.payment_mint,
            &ctx.accounts.destination,
            &ctx.accounts.config.to_account_info(),
            amount,
            ctx.accounts.config.payment_decimals,
            Some(signer_seeds),
        )?;
        emit_cpi!(ReferralClaimed {
            config: ctx.accounts.config.key(),
            referrer: ctx.accounts.referrer.key(),
            amount,
        });
        Ok(())
    }

    pub fn set_paused(ctx: Context<ManageConfig>, paused: bool) -> Result<()> {
        require_admin_or_maintainer(&ctx.accounts.config, ctx.accounts.authority.key())?;
        ctx.accounts.config.paused = paused;
        emit_cpi!(PauseChanged {
            config: ctx.accounts.config.key(),
            paused,
            authority: ctx.accounts.authority.key(),
        });
        Ok(())
    }

    pub fn set_roles(ctx: Context<ManageConfig>, args: SetRolesArgs) -> Result<()> {
        require_keys_eq!(
            ctx.accounts.authority.key(),
            ctx.accounts.config.admin,
            LeaguefunError::Unauthorized
        );
        require_keys_neq!(args.admin, Pubkey::default());
        require_keys_neq!(args.maintainer, Pubkey::default());
        require_keys_neq!(args.settlement_authority, Pubkey::default());
        require!(
            args.voucher_signer != [0; 32],
            LeaguefunError::InvalidVoucherSigner
        );

        let config = &mut ctx.accounts.config;
        config.admin = args.admin;
        config.maintainer = args.maintainer;
        config.settlement_authority = args.settlement_authority;
        config.voucher_signer = args.voucher_signer;
        emit_cpi!(RolesChanged {
            config: ctx.accounts.config.key(),
            admin: args.admin,
            maintainer: args.maintainer,
            settlement_authority: args.settlement_authority,
            voucher_signer: args.voucher_signer,
        });
        Ok(())
    }

    pub fn fund_rent_vault(ctx: Context<FundRentVault>, lamports: u64) -> Result<()> {
        require_admin_or_maintainer(&ctx.accounts.config, ctx.accounts.authority.key())?;
        require!(lamports > 0, LeaguefunError::InvalidAmount);
        anchor_lang::system_program::transfer(
            CpiContext::new(
                ctx.accounts.system_program.key(),
                anchor_lang::system_program::Transfer {
                    from: ctx.accounts.authority.to_account_info(),
                    to: ctx.accounts.rent_vault.to_account_info(),
                },
            ),
            lamports,
        )?;
        emit_cpi!(RentVaultFunded {
            config: ctx.accounts.config.key(),
            rent_vault: ctx.accounts.rent_vault.key(),
            authority: ctx.accounts.authority.key(),
            lamports,
            balance: ctx.accounts.rent_vault.lamports(),
        });
        Ok(())
    }

    /// Admin only: the vault keeps its rent-exempt reserve.
    pub fn withdraw_rent_vault(ctx: Context<WithdrawRentVault>, lamports: u64) -> Result<()> {
        require_keys_eq!(
            ctx.accounts.authority.key(),
            ctx.accounts.config.admin,
            LeaguefunError::Unauthorized
        );
        require!(lamports > 0, LeaguefunError::InvalidAmount);
        let reserve = Rent::get()?.minimum_balance(0);
        require!(
            ctx.accounts.rent_vault.lamports() >= checked_add(lamports, reserve)?,
            LeaguefunError::RentVaultInsufficient
        );
        let config_key = ctx.accounts.config.key();
        let bump = [ctx.bumps.rent_vault];
        let vault_seeds: &[&[u8]] = &[RENT_VAULT_SEED, config_key.as_ref(), &bump];
        anchor_lang::system_program::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.system_program.key(),
                anchor_lang::system_program::Transfer {
                    from: ctx.accounts.rent_vault.to_account_info(),
                    to: ctx.accounts.destination.to_account_info(),
                },
                &[vault_seeds],
            ),
            lamports,
        )?;
        emit_cpi!(RentVaultWithdrawn {
            config: config_key,
            rent_vault: ctx.accounts.rent_vault.key(),
            destination: ctx.accounts.destination.key(),
            lamports,
            balance: ctx.accounts.rent_vault.lamports(),
        });
        Ok(())
    }

    pub fn fund_treasury(ctx: Context<FundTreasury>, amount: u64) -> Result<()> {
        require_not_paused(&ctx.accounts.config)?;
        require!(amount > 0, LeaguefunError::InvalidAmount);
        transfer_checked(
            &ctx.accounts.token_program,
            &ctx.accounts.source,
            &ctx.accounts.payment_mint,
            &ctx.accounts.treasury_vault,
            &ctx.accounts.funder.to_account_info(),
            amount,
            ctx.accounts.config.payment_decimals,
            None,
        )?;
        emit_cpi!(TreasuryFunded {
            config: ctx.accounts.config.key(),
            funder: ctx.accounts.funder.key(),
            amount,
        });
        Ok(())
    }

    /// Replay protection is the league address derived from the signed UUID: a
    /// second create fails because the league account exists.
    pub fn create_league(ctx: Context<CreateLeague>, args: CreateLeagueArgs) -> Result<()> {
        require_not_paused(&ctx.accounts.config)?;
        require_no_referral(args.referrer, args.referral_bps)?;
        let now = current_unix_timestamp()?;
        require!(args.expires_at >= now, LeaguefunError::VoucherExpired);
        require!(
            args.settlement_eligible_at >= now,
            LeaguefunError::SettlementEligibilityExpired
        );

        let config_key = ctx.accounts.config.key();
        let creator_key = ctx.accounts.creator.key();
        let message = create_voucher_message(
            &ctx.accounts.config,
            crate::ID,
            config_key,
            creator_key,
            &args,
        );
        verify_voucher_instruction(
            &ctx.accounts.instructions.to_account_info(),
            &ctx.accounts.config.voucher_signer,
            &message,
        )?;

        let rent_vault = RentVault::new(
            &ctx.accounts.rent_vault,
            config_key,
            ctx.bumps.rent_vault,
            &ctx.accounts.system_program,
        );
        let league_key = ctx.accounts.league.key();
        let league_info = ctx.accounts.league.to_account_info();
        let mut league = rent_vault.create::<League>(
            &league_info,
            &[
                LEAGUE_SEED,
                config_key.as_ref(),
                args.uuid.as_ref(),
                &[ctx.bumps.league],
            ],
            League::SPACE,
        )?;
        let league_vault_info = ctx.accounts.league_vault.to_account_info();
        require_keys_eq!(
            league_vault_info.key(),
            anchor_spl::associated_token::get_associated_token_address_with_program_id(
                &league_key,
                &ctx.accounts.payment_mint.key(),
                &ctx.accounts.token_program.key(),
            ),
            LeaguefunError::InvalidLeagueVault
        );
        // Anyone can open a known associated token address first; the league
        // then adopts it.
        if league_vault_info.data_is_empty() {
            rent_vault.create_associated_token_account(
                &league_vault_info,
                &league_info,
                &ctx.accounts.payment_mint.to_account_info(),
                &ctx.accounts.token_program.to_account_info(),
                &ctx.accounts.associated_token_program.to_account_info(),
            )?;
        }
        require_keys_eq!(
            *league_vault_info.owner,
            ctx.accounts.token_program.key(),
            LeaguefunError::InvalidLeagueVault
        );
        let league_vault =
            TokenAccount::try_deserialize(&mut &league_vault_info.try_borrow_data()?[..])?;
        require!(
            league_vault.mint == ctx.accounts.payment_mint.key()
                && league_vault.owner == league_key,
            LeaguefunError::InvalidLeagueVault
        );

        league.version = ACCOUNT_VERSION;
        league.config = config_key;
        league.uuid = args.uuid;
        league.creator = creator_key;
        league.payment_mint = ctx.accounts.payment_mint.key();
        league.league_vault = league_vault_info.key();
        league.entry_fee = args.entry_fee;
        league.treasury_seed = args.treasury_seed;
        league.settlement_eligible_at = args.settlement_eligible_at;
        league.state = LeagueState::Open;
        league.settled = false;
        league.pool = args.treasury_seed;
        league.root = [0; 32];
        league.total = 0;
        league.paid = 0;
        league.bump = ctx.bumps.league;
        league.save()?;

        if args.treasury_seed > 0 {
            let config_id = ctx.accounts.config.config_id;
            let bump = [ctx.accounts.config.bump];
            let signer_seeds: &[&[u8]] = &[CONFIG_SEED, config_id.as_ref(), bump.as_ref()];
            transfer_checked(
                &ctx.accounts.token_program,
                &ctx.accounts.treasury_vault,
                &ctx.accounts.payment_mint,
                &league_vault_info,
                &ctx.accounts.config.to_account_info(),
                args.treasury_seed,
                ctx.accounts.config.payment_decimals,
                Some(signer_seeds),
            )?;
        }
        emit_cpi!(LeagueCreated {
            config: config_key,
            league: league_key,
            uuid: args.uuid,
            creator: creator_key,
            entry_fee: args.entry_fee,
            treasury_seed: args.treasury_seed,
            settlement_eligible_at: args.settlement_eligible_at,
        });
        Ok(())
    }

    /// Replay protection is the voucher expiry and the server's one
    /// application per wallet; the chain accepts a repeated join as a second
    /// paid entry, and the refund list repays each one.
    pub fn join_league(ctx: Context<JoinLeague>, args: JoinLeagueArgs) -> Result<()> {
        require_not_paused(&ctx.accounts.config)?;
        require!(
            ctx.accounts.league.state == LeagueState::Open,
            LeaguefunError::LeagueNotOpen
        );
        require!(
            args.amount == ctx.accounts.league.entry_fee,
            LeaguefunError::InvalidEntryPayment
        );
        require_valid_referral(ctx.accounts.wallet.key(), args.referrer, args.referral_bps)?;
        let now = current_unix_timestamp()?;
        require!(args.expires_at >= now, LeaguefunError::VoucherExpired);
        // Joins stop at eligibility, as on Base: the player set is final before the prize list.
        require!(
            now < ctx.accounts.league.settlement_eligible_at,
            LeaguefunError::LeagueNotJoinable
        );
        let message = join_voucher_message(
            &ctx.accounts.config,
            crate::ID,
            ctx.accounts.config.key(),
            ctx.accounts.wallet.key(),
            ctx.accounts.league.key(),
            &args,
        );
        verify_voucher_instruction(
            &ctx.accounts.instructions.to_account_info(),
            &ctx.accounts.config.voucher_signer,
            &message,
        )?;

        let protocol_fee = calculate_protocol_fee(args.amount)?;
        let refundable = checked_sub(args.amount, protocol_fee)?;
        // The referral share is carved from the realized fee, as on Base.
        let referral_amount = calculate_referral_share(protocol_fee, args.referral_bps)?;
        let fee_to_recipient = checked_sub(protocol_fee, referral_amount)?;
        if referral_amount > 0 {
            credit_referral(
                ctx.accounts,
                args.referrer,
                referral_amount,
                ctx.bumps.rent_vault,
            )?;
            transfer_checked(
                &ctx.accounts.token_program,
                &ctx.accounts.source,
                &ctx.accounts.payment_mint,
                ctx.accounts.referral_vault.as_ref(),
                &ctx.accounts.wallet.to_account_info(),
                referral_amount,
                ctx.accounts.config.payment_decimals,
                None,
            )?;
        }
        if fee_to_recipient > 0 {
            transfer_checked(
                &ctx.accounts.token_program,
                &ctx.accounts.source,
                &ctx.accounts.payment_mint,
                &ctx.accounts.fee_destination,
                &ctx.accounts.wallet.to_account_info(),
                fee_to_recipient,
                ctx.accounts.config.payment_decimals,
                None,
            )?;
        }
        if refundable > 0 {
            transfer_checked(
                &ctx.accounts.token_program,
                &ctx.accounts.source,
                &ctx.accounts.payment_mint,
                &ctx.accounts.league_vault,
                &ctx.accounts.wallet.to_account_info(),
                refundable,
                ctx.accounts.config.payment_decimals,
                None,
            )?;
        }
        ctx.accounts.league.pool = checked_add(ctx.accounts.league.pool, refundable)?;

        emit_cpi!(LeagueJoined {
            config: ctx.accounts.config.key(),
            league: ctx.accounts.league.key(),
            wallet: ctx.accounts.wallet.key(),
            amount: args.amount,
            refundable,
            protocol_fee,
            referrer: args.referrer,
            referral_amount,
        });
        Ok(())
    }

    pub fn sponsor_league(ctx: Context<SponsorLeague>, amount: u64) -> Result<()> {
        require_not_paused(&ctx.accounts.config)?;
        require!(amount > 0, LeaguefunError::InvalidAmount);
        require!(
            ctx.accounts.league.state == LeagueState::Open,
            LeaguefunError::LeagueNotOpen
        );
        // The prize list is final once the league can settle.
        require!(
            current_unix_timestamp()? < ctx.accounts.league.settlement_eligible_at,
            LeaguefunError::SponsorshipClosed
        );
        transfer_checked(
            &ctx.accounts.token_program,
            &ctx.accounts.source,
            &ctx.accounts.payment_mint,
            &ctx.accounts.league_vault,
            &ctx.accounts.sponsor.to_account_info(),
            amount,
            ctx.accounts.config.payment_decimals,
            None,
        )?;
        ctx.accounts.league.pool = checked_add(ctx.accounts.league.pool, amount)?;
        emit_cpi!(LeagueSponsored {
            config: ctx.accounts.config.key(),
            league: ctx.accounts.league.key(),
            sponsor: ctx.accounts.sponsor.key(),
            amount,
        });
        Ok(())
    }

    /// Moves no tokens: the pool stays in the league vault until the server
    /// publishes the refund list.
    pub fn cancel_league(ctx: Context<CancelLeague>) -> Result<()> {
        require_admin_or_maintainer(&ctx.accounts.config, ctx.accounts.authority.key())?;
        require!(
            ctx.accounts.league.state == LeagueState::Open,
            LeaguefunError::LeagueNotOpen
        );
        ctx.accounts.league.state = LeagueState::Cancelled;
        emit_cpi!(LeagueCancelled {
            config: ctx.accounts.config.key(),
            league: ctx.accounts.league.key(),
            pool: ctx.accounts.league.pool,
        });
        Ok(())
    }

    /// Publishes the prize list, or the refund list of a cancelled league, as
    /// one root and one total. The server is trusted for the list; the chain
    /// only keeps the total inside the league's pool. The remainder goes to
    /// the treasury. An empty list (zero root, zero total) settles a league
    /// with nothing to pay.
    pub fn publish_settlement(
        ctx: Context<PublishSettlement>,
        args: PublishSettlementArgs,
    ) -> Result<()> {
        require_not_paused(&ctx.accounts.config)?;
        require_settlement_or_admin(&ctx.accounts.config, ctx.accounts.authority.key())?;
        let league = &ctx.accounts.league;
        require!(!league.settled, LeaguefunError::AlreadySettled);
        require!(
            (args.root == [0; 32]) == (args.total == 0),
            LeaguefunError::InvalidSettlement
        );
        let refund = match league.state {
            LeagueState::Cancelled => true,
            LeagueState::Open => {
                require!(
                    current_unix_timestamp()? >= league.settlement_eligible_at,
                    LeaguefunError::SettlementNotEligible
                );
                false
            }
            LeagueState::Completed => return err!(LeaguefunError::AlreadySettled),
        };
        // A prize list built before a cancel must not become the refund list.
        require!(args.refund == refund, LeaguefunError::WrongSettlementKind);
        require!(
            args.total <= league.pool,
            LeaguefunError::SettlementExceedsPool
        );
        let remainder = league.pool - args.total;
        if remainder > 0 {
            transfer_from_league(
                &ctx.accounts.config,
                &ctx.accounts.league,
                &ctx.accounts.league_vault,
                &ctx.accounts.payment_mint,
                &ctx.accounts.treasury_vault,
                &ctx.accounts.token_program,
                remainder,
            )?;
        }

        let league = &mut ctx.accounts.league;
        league.settled = true;
        league.root = args.root;
        league.total = args.total;
        if !refund {
            league.state = LeagueState::Completed;
        }
        emit_cpi!(SettlementPublished {
            league: ctx.accounts.league.key(),
            refund,
            root: args.root,
            total: args.total,
            remainder,
            list_hash: args.list_hash,
        });
        Ok(())
    }

    /// Pays one leaf of the published list to its account. Anyone can submit
    /// the claim; the tokens go only to a token account the leaf's account owns.
    pub fn claim_settlement(
        ctx: Context<ClaimSettlement>,
        args: ClaimSettlementArgs,
    ) -> Result<()> {
        require_not_paused(&ctx.accounts.config)?;
        require!(
            ctx.accounts.league.settled && ctx.accounts.league.root != [0; 32],
            LeaguefunError::NotSettled
        );
        require!(args.amount > 0, LeaguefunError::InvalidAmount);
        let leaf = merkle::leaf(
            args.index,
            &ctx.accounts.account.key().to_bytes(),
            args.amount,
        );
        require!(
            merkle::verify(&args.proof, &ctx.accounts.league.root, leaf),
            LeaguefunError::InvalidProof
        );

        let config_key = ctx.accounts.config.key();
        let league_key = ctx.accounts.league.key();
        let page_index = args.index / CLAIM_PAGE_BITS;
        let rent_vault = RentVault::new(
            &ctx.accounts.rent_vault,
            config_key,
            ctx.bumps.rent_vault,
            &ctx.accounts.system_program,
        );
        let page_seed = page_index.to_le_bytes();
        let (page_key, page_bump) = Pubkey::find_program_address(
            &[CLAIM_PAGE_SEED, league_key.as_ref(), &page_seed],
            &crate::ID,
        );
        let page_info = ctx.accounts.claim_page.to_account_info();
        require_keys_eq!(page_info.key(), page_key, LeaguefunError::InvalidClaimPage);
        let mut page = rent_vault.load_or_create::<ClaimPage>(
            &page_info,
            &[
                CLAIM_PAGE_SEED,
                league_key.as_ref(),
                &page_seed,
                &[page_bump],
            ],
            ClaimPage::SPACE,
        )?;
        if page.version == 0 {
            page.version = ACCOUNT_VERSION;
            page.league = league_key;
            page.page_index = page_index;
            page.bump = page_bump;
        }
        require!(
            page.version == ACCOUNT_VERSION
                && page.league == league_key
                && page.page_index == page_index,
            LeaguefunError::InvalidClaimPage
        );
        let bit = args.index % CLAIM_PAGE_BITS;
        let byte = (bit / 8) as usize;
        let mask = 1_u8 << (bit % 8);
        require!(
            page.bitmap[byte] & mask == 0,
            LeaguefunError::AlreadyClaimed
        );
        page.bitmap[byte] |= mask;
        page.save()?;

        let league = &mut ctx.accounts.league;
        require!(
            args.amount <= league.total - league.paid,
            LeaguefunError::SettlementExceedsTotal
        );
        league.paid += args.amount;
        transfer_from_league(
            &ctx.accounts.config,
            &ctx.accounts.league,
            &ctx.accounts.league_vault,
            &ctx.accounts.payment_mint,
            &ctx.accounts.destination,
            &ctx.accounts.token_program,
            args.amount,
        )?;
        emit_cpi!(SettlementClaimed {
            league: league_key,
            index: args.index,
            account: ctx.accounts.account.key(),
            amount: args.amount,
        });
        Ok(())
    }
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct InitializeConfigArgs {
    pub config_id: [u8; 32],
    pub network_genesis_hash: [u8; 32],
    pub maintainer: Pubkey,
    pub settlement_authority: Pubkey,
    pub voucher_signer: [u8; 32],
    pub fee_recipient: Pubkey,
    pub protocol_fee_bps: u16,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct SetRolesArgs {
    pub admin: Pubkey,
    pub maintainer: Pubkey,
    pub settlement_authority: Pubkey,
    pub voucher_signer: [u8; 32],
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct CreateLeagueArgs {
    pub uuid: [u8; 16],
    pub entry_fee: u64,
    pub treasury_seed: u64,
    pub settlement_eligible_at: u64,
    pub referrer: Pubkey,
    pub referral_bps: u16,
    pub expires_at: u64,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct JoinLeagueArgs {
    pub amount: u64,
    pub referrer: Pubkey,
    pub referral_bps: u16,
    pub expires_at: u64,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct PublishSettlementArgs {
    /// The kind the list was built as; the chain refuses the other kind.
    pub refund: bool,
    pub root: [u8; 32],
    pub total: u64,
    /// keccak256 of the public prize file (docs/DECISIONS.md 2026-09-23 #18).
    pub list_hash: [u8; 32],
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct ClaimSettlementArgs {
    pub index: u64,
    pub amount: u64,
    pub proof: Vec<[u8; 32]>,
}

#[derive(Accounts)]
#[instruction(args: InitializeConfigArgs)]
pub struct InitializeConfig<'info> {
    #[account(
        init,
        payer = authority,
        space = Config::SPACE,
        seeds = [CONFIG_SEED, args.config_id.as_ref()],
        bump
    )]
    pub config: Box<Account<'info, Config>>,
    #[account(
        init_if_needed,
        payer = authority,
        associated_token::mint = payment_mint,
        associated_token::authority = config,
        associated_token::token_program = token_program
    )]
    pub treasury_vault: Account<'info, TokenAccount>,
    #[account(
        init,
        payer = authority,
        seeds = [REFERRAL_VAULT_SEED, config.key().as_ref()],
        bump,
        token::mint = payment_mint,
        token::authority = config,
        token::token_program = token_program
    )]
    pub referral_vault: Box<Account<'info, TokenAccount>>,
    pub payment_mint: Account<'info, Mint>,
    #[account(
        constraint = program.programdata_address()? == Some(program_data.key()) @ LeaguefunError::Unauthorized
    )]
    pub program: Program<'info, LeaguefunSolana>,
    #[account(
        constraint = program_data.upgrade_authority_address == Some(authority.key()) @ LeaguefunError::Unauthorized
    )]
    pub program_data: Account<'info, ProgramData>,
    #[account(mut)]
    pub authority: Signer<'info>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[event_cpi]
#[derive(Accounts)]
pub struct ManageConfig<'info> {
    #[account(
        mut,
        seeds = [CONFIG_SEED, config.config_id.as_ref()],
        bump = config.bump,
        constraint = config.version == CONFIG_ACCOUNT_VERSION @ LeaguefunError::UnsupportedAccountVersion
    )]
    pub config: Account<'info, Config>,
    pub authority: Signer<'info>,
}

#[event_cpi]
#[derive(Accounts)]
pub struct FundTreasury<'info> {
    #[account(
        seeds = [CONFIG_SEED, config.config_id.as_ref()],
        bump = config.bump,
        has_one = payment_mint,
        constraint = config.version == CONFIG_ACCOUNT_VERSION @ LeaguefunError::UnsupportedAccountVersion
    )]
    pub config: Account<'info, Config>,
    pub payment_mint: Account<'info, Mint>,
    #[account(
        mut,
        token::mint = payment_mint,
        token::authority = funder,
        token::token_program = token_program
    )]
    pub source: Account<'info, TokenAccount>,
    #[account(
        mut,
        associated_token::mint = payment_mint,
        associated_token::authority = config,
        associated_token::token_program = token_program
    )]
    pub treasury_vault: Account<'info, TokenAccount>,
    pub funder: Signer<'info>,
    pub token_program: Program<'info, Token>,
}

#[event_cpi]
#[derive(Accounts)]
pub struct WithdrawRentVault<'info> {
    #[account(
        seeds = [CONFIG_SEED, config.config_id.as_ref()],
        bump = config.bump,
        constraint = config.version == CONFIG_ACCOUNT_VERSION @ LeaguefunError::UnsupportedAccountVersion
    )]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [RENT_VAULT_SEED, config.key().as_ref()], bump)]
    pub rent_vault: SystemAccount<'info>,
    #[account(mut)]
    pub destination: SystemAccount<'info>,
    pub authority: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[event_cpi]
#[derive(Accounts)]
pub struct FundRentVault<'info> {
    #[account(
        seeds = [CONFIG_SEED, config.config_id.as_ref()],
        bump = config.bump,
        constraint = config.version == CONFIG_ACCOUNT_VERSION @ LeaguefunError::UnsupportedAccountVersion
    )]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [RENT_VAULT_SEED, config.key().as_ref()], bump)]
    pub rent_vault: SystemAccount<'info>,
    #[account(mut)]
    pub authority: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[event_cpi]
#[derive(Accounts)]
#[instruction(args: CreateLeagueArgs)]
pub struct CreateLeague<'info> {
    #[account(
        seeds = [CONFIG_SEED, config.config_id.as_ref()],
        bump = config.bump,
        has_one = payment_mint,
        constraint = config.version == CONFIG_ACCOUNT_VERSION @ LeaguefunError::UnsupportedAccountVersion
    )]
    pub config: Box<Account<'info, Config>>,
    pub payment_mint: Account<'info, Mint>,
    /// CHECK: Created in the handler from the rent vault; the seeds fix its address.
    #[account(mut, seeds = [LEAGUE_SEED, config.key().as_ref(), args.uuid.as_ref()], bump)]
    pub league: UncheckedAccount<'info>,
    #[account(
        mut,
        associated_token::mint = payment_mint,
        associated_token::authority = config,
        associated_token::token_program = token_program
    )]
    pub treasury_vault: Account<'info, TokenAccount>,
    /// CHECK: The handler requires the league's associated token address and creates it from the rent vault.
    #[account(mut)]
    pub league_vault: UncheckedAccount<'info>,
    pub creator: Signer<'info>,
    /// CHECK: The address constraint requires the instruction sysvar.
    #[account(address = INSTRUCTIONS_SYSVAR_ID)]
    pub instructions: UncheckedAccount<'info>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
    #[account(mut, seeds = [RENT_VAULT_SEED, config.key().as_ref()], bump)]
    pub rent_vault: SystemAccount<'info>,
}

#[event_cpi]
#[derive(Accounts)]
pub struct JoinLeague<'info> {
    #[account(
        seeds = [CONFIG_SEED, config.config_id.as_ref()],
        bump = config.bump,
        has_one = payment_mint,
        constraint = config.version == CONFIG_ACCOUNT_VERSION @ LeaguefunError::UnsupportedAccountVersion
    )]
    pub config: Box<Account<'info, Config>>,
    pub payment_mint: Account<'info, Mint>,
    #[account(
        mut,
        seeds = [LEAGUE_SEED, config.key().as_ref(), league.uuid.as_ref()],
        bump = league.bump,
        has_one = config,
        has_one = league_vault,
        constraint = league.version == ACCOUNT_VERSION @ LeaguefunError::UnsupportedAccountVersion
    )]
    pub league: Box<Account<'info, League>>,
    #[account(mut)]
    pub league_vault: Account<'info, TokenAccount>,
    #[account(
        mut,
        token::mint = payment_mint,
        token::authority = wallet,
        token::token_program = token_program
    )]
    pub source: Account<'info, TokenAccount>,
    /// The fee recipient's associated token account, so fees land at one address.
    #[account(
        mut,
        associated_token::mint = payment_mint,
        associated_token::authority = config.fee_recipient,
        associated_token::token_program = token_program
    )]
    pub fee_destination: Account<'info, TokenAccount>,
    pub wallet: Signer<'info>,
    /// CHECK: The address constraint requires the instruction sysvar.
    #[account(address = INSTRUCTIONS_SYSVAR_ID)]
    pub instructions: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    #[account(mut, seeds = [REFERRAL_VAULT_SEED, config.key().as_ref()], bump)]
    pub referral_vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, seeds = [RENT_VAULT_SEED, config.key().as_ref()], bump)]
    pub rent_vault: SystemAccount<'info>,
    pub system_program: Program<'info, System>,
    /// CHECK: Required only when the join pays a referral share; the handler
    /// checks its address and opens it from the rent vault.
    #[account(mut)]
    pub referral_balance: Option<UncheckedAccount<'info>>,
}

#[event_cpi]
#[derive(Accounts)]
pub struct BuyPro<'info> {
    #[account(
        seeds = [CONFIG_SEED, config.config_id.as_ref()],
        bump = config.bump,
        has_one = payment_mint,
        constraint = config.version == CONFIG_ACCOUNT_VERSION @ LeaguefunError::UnsupportedAccountVersion
    )]
    pub config: Box<Account<'info, Config>>,
    pub payment_mint: Account<'info, Mint>,
    #[account(
        mut,
        token::mint = payment_mint,
        token::authority = buyer,
        token::token_program = token_program
    )]
    pub source: Account<'info, TokenAccount>,
    /// The fee recipient's associated token account, so fees land at one address.
    #[account(
        mut,
        associated_token::mint = payment_mint,
        associated_token::authority = config.fee_recipient,
        associated_token::token_program = token_program
    )]
    pub fee_destination: Account<'info, TokenAccount>,
    pub buyer: Signer<'info>,
    pub token_program: Program<'info, Token>,
}

#[event_cpi]
#[derive(Accounts)]
pub struct ClaimReferral<'info> {
    #[account(
        seeds = [CONFIG_SEED, config.config_id.as_ref()],
        bump = config.bump,
        has_one = payment_mint,
        constraint = config.version == CONFIG_ACCOUNT_VERSION @ LeaguefunError::UnsupportedAccountVersion
    )]
    pub config: Box<Account<'info, Config>>,
    pub payment_mint: Account<'info, Mint>,
    #[account(
        mut,
        seeds = [REFERRAL_BALANCE_SEED, config.key().as_ref(), referrer.key().as_ref()],
        bump = referral_balance.bump,
        has_one = config,
        has_one = referrer,
        constraint = referral_balance.version == ACCOUNT_VERSION @ LeaguefunError::UnsupportedAccountVersion
    )]
    pub referral_balance: Account<'info, ReferralBalance>,
    #[account(mut, seeds = [REFERRAL_VAULT_SEED, config.key().as_ref()], bump)]
    pub referral_vault: Box<Account<'info, TokenAccount>>,
    #[account(
        mut,
        token::mint = payment_mint,
        token::authority = referrer,
        token::token_program = token_program
    )]
    pub destination: Account<'info, TokenAccount>,
    /// CHECK: The referral PDA and destination owner both bind this key. The
    /// instruction is permissionless so any active wallet can pay the fee for
    /// a linked referrer's withdrawal without changing who receives funds.
    pub referrer: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
}

#[event_cpi]
#[derive(Accounts)]
pub struct SponsorLeague<'info> {
    #[account(
        seeds = [CONFIG_SEED, config.config_id.as_ref()],
        bump = config.bump,
        has_one = payment_mint,
        constraint = config.version == CONFIG_ACCOUNT_VERSION @ LeaguefunError::UnsupportedAccountVersion
    )]
    pub config: Box<Account<'info, Config>>,
    pub payment_mint: Account<'info, Mint>,
    #[account(
        mut,
        seeds = [LEAGUE_SEED, config.key().as_ref(), league.uuid.as_ref()],
        bump = league.bump,
        has_one = config,
        has_one = league_vault,
        constraint = league.version == ACCOUNT_VERSION @ LeaguefunError::UnsupportedAccountVersion
    )]
    pub league: Box<Account<'info, League>>,
    #[account(mut)]
    pub league_vault: Account<'info, TokenAccount>,
    #[account(
        mut,
        token::mint = payment_mint,
        token::authority = sponsor,
        token::token_program = token_program
    )]
    pub source: Account<'info, TokenAccount>,
    pub sponsor: Signer<'info>,
    pub token_program: Program<'info, Token>,
}

#[event_cpi]
#[derive(Accounts)]
pub struct CancelLeague<'info> {
    #[account(
        seeds = [CONFIG_SEED, config.config_id.as_ref()],
        bump = config.bump,
        constraint = config.version == CONFIG_ACCOUNT_VERSION @ LeaguefunError::UnsupportedAccountVersion
    )]
    pub config: Box<Account<'info, Config>>,
    #[account(
        mut,
        seeds = [LEAGUE_SEED, config.key().as_ref(), league.uuid.as_ref()],
        bump = league.bump,
        has_one = config,
        constraint = league.version == ACCOUNT_VERSION @ LeaguefunError::UnsupportedAccountVersion
    )]
    pub league: Box<Account<'info, League>>,
    pub authority: Signer<'info>,
}

#[event_cpi]
#[derive(Accounts)]
pub struct PublishSettlement<'info> {
    #[account(
        seeds = [CONFIG_SEED, config.config_id.as_ref()],
        bump = config.bump,
        has_one = payment_mint,
        constraint = config.version == CONFIG_ACCOUNT_VERSION @ LeaguefunError::UnsupportedAccountVersion
    )]
    pub config: Box<Account<'info, Config>>,
    pub payment_mint: Account<'info, Mint>,
    #[account(
        mut,
        seeds = [LEAGUE_SEED, config.key().as_ref(), league.uuid.as_ref()],
        bump = league.bump,
        has_one = config,
        has_one = league_vault,
        constraint = league.version == ACCOUNT_VERSION @ LeaguefunError::UnsupportedAccountVersion
    )]
    pub league: Box<Account<'info, League>>,
    #[account(mut)]
    pub league_vault: Account<'info, TokenAccount>,
    #[account(
        mut,
        associated_token::mint = payment_mint,
        associated_token::authority = config,
        associated_token::token_program = token_program
    )]
    pub treasury_vault: Account<'info, TokenAccount>,
    pub authority: Signer<'info>,
    pub token_program: Program<'info, Token>,
}

#[event_cpi]
#[derive(Accounts)]
pub struct ClaimSettlement<'info> {
    #[account(
        seeds = [CONFIG_SEED, config.config_id.as_ref()],
        bump = config.bump,
        has_one = payment_mint,
        constraint = config.version == CONFIG_ACCOUNT_VERSION @ LeaguefunError::UnsupportedAccountVersion
    )]
    pub config: Box<Account<'info, Config>>,
    pub payment_mint: Account<'info, Mint>,
    #[account(
        mut,
        seeds = [LEAGUE_SEED, config.key().as_ref(), league.uuid.as_ref()],
        bump = league.bump,
        has_one = config,
        has_one = league_vault,
        constraint = league.version == ACCOUNT_VERSION @ LeaguefunError::UnsupportedAccountVersion
    )]
    pub league: Box<Account<'info, League>>,
    #[account(mut)]
    pub league_vault: Account<'info, TokenAccount>,
    /// CHECK: The handler requires the page address for the claimed index, then
    /// loads it or creates it from the rent vault.
    #[account(mut)]
    pub claim_page: UncheckedAccount<'info>,
    /// CHECK: The leaf's account; the proof binds it, and the destination must be its token account.
    pub account: UncheckedAccount<'info>,
    #[account(
        mut,
        token::mint = payment_mint,
        token::authority = account,
        token::token_program = token_program
    )]
    pub destination: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
    #[account(mut, seeds = [RENT_VAULT_SEED, config.key().as_ref()], bump)]
    pub rent_vault: SystemAccount<'info>,
}

#[account]
pub struct Config {
    pub version: u8,
    pub config_id: [u8; 32],
    pub network_genesis_hash: [u8; 32],
    pub deployment_domain: [u8; 32],
    pub admin: Pubkey,
    pub maintainer: Pubkey,
    pub settlement_authority: Pubkey,
    pub voucher_signer: [u8; 32],
    pub payment_mint: Pubkey,
    pub fee_recipient: Pubkey,
    pub protocol_fee_bps: u16,
    pub payment_decimals: u8,
    pub paused: bool,
    pub bump: u8,
    pub pro_price: u64,
}

impl Config {
    pub const SPACE: usize = 8 + 1 + (32 * 9) + 2 + 1 + 1 + 1 + 8;
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub enum LeagueState {
    Open,
    Completed,
    Cancelled,
}

/// A league's money. The chain keeps no member list: the server publishes one
/// root and one total, and `paid` never passes `total`.
#[account]
pub struct League {
    pub version: u8,
    pub config: Pubkey,
    pub uuid: [u8; 16],
    pub creator: Pubkey,
    pub payment_mint: Pubkey,
    pub league_vault: Pubkey,
    pub entry_fee: u64,
    pub treasury_seed: u64,
    pub settlement_eligible_at: u64,
    pub state: LeagueState,
    pub settled: bool,
    pub pool: u64,
    pub root: [u8; 32],
    pub total: u64,
    pub paid: u64,
    pub bump: u8,
}

impl League {
    pub const SPACE: usize = 8 + 1 + 32 + 16 + (32 * 3) + (8 * 3) + 1 + 1 + 8 + 32 + 8 + 8 + 1;
}

/// One bit per leaf index, for CLAIM_PAGE_BITS indexes of one league.
#[account]
pub struct ClaimPage {
    pub version: u8,
    pub league: Pubkey,
    pub page_index: u64,
    pub bitmap: [u8; CLAIM_PAGE_BYTES],
    pub bump: u8,
}

impl ClaimPage {
    pub const SPACE: usize = 8 + 1 + 32 + 8 + CLAIM_PAGE_BYTES + 1;
}

/// One referrer's unclaimed referral share in one Config. It is never closed,
/// so later credits reuse it.
#[account]
pub struct ReferralBalance {
    pub version: u8,
    pub config: Pubkey,
    pub referrer: Pubkey,
    pub claimable: u64,
    pub bump: u8,
}

impl ReferralBalance {
    pub const SPACE: usize = 8 + 1 + 32 + 32 + 8 + 1;
}

#[event]
pub struct ProPriceChanged {
    pub config: Pubkey,
    pub previous: u64,
    pub price: u64,
}

#[event]
pub struct ProBought {
    pub config: Pubkey,
    pub buyer: Pubkey,
    pub amount: u64,
}

#[event]
pub struct ReferralClaimed {
    pub config: Pubkey,
    pub referrer: Pubkey,
    pub amount: u64,
}

#[event]
pub struct PauseChanged {
    pub config: Pubkey,
    pub paused: bool,
    pub authority: Pubkey,
}

#[event]
pub struct RolesChanged {
    pub config: Pubkey,
    pub admin: Pubkey,
    pub maintainer: Pubkey,
    pub settlement_authority: Pubkey,
    pub voucher_signer: [u8; 32],
}

#[event]
pub struct RentVaultFunded {
    pub config: Pubkey,
    pub rent_vault: Pubkey,
    pub authority: Pubkey,
    pub lamports: u64,
    pub balance: u64,
}

#[event]
pub struct RentVaultWithdrawn {
    pub config: Pubkey,
    pub rent_vault: Pubkey,
    pub destination: Pubkey,
    pub lamports: u64,
    pub balance: u64,
}

#[event]
pub struct TreasuryFunded {
    pub config: Pubkey,
    pub funder: Pubkey,
    pub amount: u64,
}

#[event]
pub struct LeagueCreated {
    pub config: Pubkey,
    pub league: Pubkey,
    pub uuid: [u8; 16],
    pub creator: Pubkey,
    pub entry_fee: u64,
    pub treasury_seed: u64,
    pub settlement_eligible_at: u64,
}

/// `refundable` is the entry's refund-list amount if the league is cancelled.
#[event]
pub struct LeagueJoined {
    pub config: Pubkey,
    pub league: Pubkey,
    pub wallet: Pubkey,
    pub amount: u64,
    pub refundable: u64,
    pub protocol_fee: u64,
    pub referrer: Pubkey,
    pub referral_amount: u64,
}

#[event]
pub struct LeagueSponsored {
    pub config: Pubkey,
    pub league: Pubkey,
    pub sponsor: Pubkey,
    pub amount: u64,
}

#[event]
pub struct LeagueCancelled {
    pub config: Pubkey,
    pub league: Pubkey,
    pub pool: u64,
}

#[event]
pub struct SettlementPublished {
    pub league: Pubkey,
    pub refund: bool,
    pub root: [u8; 32],
    pub total: u64,
    pub remainder: u64,
    pub list_hash: [u8; 32],
}

#[event]
pub struct SettlementClaimed {
    pub league: Pubkey,
    pub index: u64,
    pub account: Pubkey,
    pub amount: u64,
}

#[error_code]
pub enum LeaguefunError {
    #[msg("The caller is not authorized.")]
    Unauthorized,
    #[msg("The program is paused.")]
    Paused,
    #[msg("The amount must be greater than zero.")]
    InvalidAmount,
    #[msg("The protocol fee must equal 5 percent.")]
    InvalidProtocolFee,
    #[msg("The payment mint must use six decimals.")]
    InvalidPaymentDecimals,
    #[msg("The network genesis hash must not be zero.")]
    InvalidNetworkIdentity,
    #[msg("The voucher signer is invalid.")]
    InvalidVoucherSigner,
    #[msg("The voucher expired.")]
    VoucherExpired,
    #[msg("A create voucher cannot carry a referral, because a create pays no fee.")]
    UnsupportedReferral,
    #[msg("The settlement eligibility timestamp is in the past.")]
    SettlementEligibilityExpired,
    #[msg("The entry payment does not equal the league entry fee.")]
    InvalidEntryPayment,
    #[msg("The account schema version is not supported.")]
    UnsupportedAccountVersion,
    #[msg("The voucher entry point must be a top-level instruction.")]
    CrossProgramVoucherInvocation,
    #[msg("The voucher verification instruction is missing or malformed.")]
    InvalidEd25519Instruction,
    #[msg("The voucher signer does not match the configured signer.")]
    VoucherSignerMismatch,
    #[msg("The verified voucher message does not match this operation.")]
    VoucherMessageMismatch,
    #[msg("The league is not open.")]
    LeagueNotOpen,
    #[msg("An arithmetic operation overflowed or underflowed.")]
    ArithmeticOverflow,
    #[msg("The league has not reached its settlement eligibility time.")]
    SettlementNotEligible,
    #[msg("The league is already settled.")]
    AlreadySettled,
    #[msg(
        "A settlement needs a zero root with a zero total, or a nonzero root with a nonzero total."
    )]
    InvalidSettlement,
    #[msg("The settlement total exceeds the league pool.")]
    SettlementExceedsPool,
    #[msg("The league has no published list to claim from.")]
    NotSettled,
    #[msg("The proof does not match the published root.")]
    InvalidProof,
    #[msg("The claim page does not match the league or index.")]
    InvalidClaimPage,
    #[msg("This leaf is already claimed.")]
    AlreadyClaimed,
    #[msg("The claim exceeds the unpaid part of the published total.")]
    SettlementExceedsTotal,
    #[msg("Sponsorship closes when the league reaches its settlement eligibility time.")]
    SponsorshipClosed,
    #[msg("The rent vault cannot pay this rent and keep its own reserve.")]
    RentVaultInsufficient,
    #[msg("The league vault is not the league's payment-token account.")]
    InvalidLeagueVault,
    #[msg("The account already exists.")]
    AccountAlreadyInitialized,
    #[msg("A referral share needs a referrer.")]
    ReferralBpsWithoutReferrer,
    #[msg("A wallet cannot refer itself.")]
    SelfReferral,
    #[msg("The referral share exceeds the maximum.")]
    ReferralBpsTooHigh,
    #[msg("The referral balance account is missing or does not match the referrer.")]
    InvalidReferralBalance,
    #[msg("The PRO payment does not equal the configured price.")]
    InvalidProAmount,
    #[msg("The referral balance is empty.")]
    NothingToClaim,
    #[msg("The list kind does not match the league: a cancelled league takes only a refund list.")]
    WrongSettlementKind,
    #[msg("Joins close when the league reaches its settlement eligibility time.")]
    LeagueNotJoinable,
}

fn require_admin_or_maintainer(config: &Config, authority: Pubkey) -> Result<()> {
    require!(
        authority == config.admin || authority == config.maintainer,
        LeaguefunError::Unauthorized
    );
    Ok(())
}

fn require_not_paused(config: &Config) -> Result<()> {
    require!(!config.paused, LeaguefunError::Paused);
    Ok(())
}

fn require_settlement_or_admin(config: &Config, authority: Pubkey) -> Result<()> {
    require!(
        authority == config.settlement_authority || authority == config.admin,
        LeaguefunError::Unauthorized
    );
    Ok(())
}

fn require_no_referral(referrer: Pubkey, referral_bps: u16) -> Result<()> {
    require!(
        referrer == Pubkey::default() && referral_bps == 0,
        LeaguefunError::UnsupportedReferral
    );
    Ok(())
}

fn require_valid_referral(wallet: Pubkey, referrer: Pubkey, referral_bps: u16) -> Result<()> {
    if referrer == Pubkey::default() {
        require!(
            referral_bps == 0,
            LeaguefunError::ReferralBpsWithoutReferrer
        );
        return Ok(());
    }
    require_keys_neq!(referrer, wallet, LeaguefunError::SelfReferral);
    require!(
        referral_bps <= MAX_REFERRAL_BPS,
        LeaguefunError::ReferralBpsTooHigh
    );
    Ok(())
}

fn calculate_referral_share(protocol_fee: u64, referral_bps: u16) -> Result<u64> {
    bps_of(protocol_fee, referral_bps)
}

fn calculate_protocol_fee(amount: u64) -> Result<u64> {
    bps_of(amount, PROTOCOL_FEE_BPS)
}

fn bps_of(amount: u64, bps: u16) -> Result<u64> {
    let share = u128::from(amount) * u128::from(bps) / u128::from(BASIS_POINTS_DENOMINATOR);
    u64::try_from(share).map_err(|_| error!(LeaguefunError::ArithmeticOverflow))
}

/// Adds `amount` to the referrer's balance in this Config, opening the balance
/// from the rent vault on the referrer's first credit.
fn credit_referral(
    accounts: &JoinLeague<'_>,
    referrer: Pubkey,
    amount: u64,
    rent_vault_bump: u8,
) -> Result<()> {
    let info = accounts
        .referral_balance
        .as_ref()
        .ok_or_else(|| error!(LeaguefunError::InvalidReferralBalance))?
        .to_account_info();
    let config_key = accounts.config.key();
    let (expected, bump) = Pubkey::find_program_address(
        &[
            REFERRAL_BALANCE_SEED,
            config_key.as_ref(),
            referrer.as_ref(),
        ],
        &crate::ID,
    );
    require_keys_eq!(info.key(), expected, LeaguefunError::InvalidReferralBalance);
    let rent_vault = RentVault::new(
        &accounts.rent_vault,
        config_key,
        rent_vault_bump,
        &accounts.system_program,
    );
    let mut balance = rent_vault.load_or_create::<ReferralBalance>(
        &info,
        &[
            REFERRAL_BALANCE_SEED,
            config_key.as_ref(),
            referrer.as_ref(),
            &[bump],
        ],
        ReferralBalance::SPACE,
    )?;
    if balance.version == 0 {
        balance.version = ACCOUNT_VERSION;
        balance.config = config_key;
        balance.referrer = referrer;
        balance.bump = bump;
    }
    require!(
        balance.version == ACCOUNT_VERSION
            && balance.config == config_key
            && balance.referrer == referrer,
        LeaguefunError::InvalidReferralBalance
    );
    balance.claimable = checked_add(balance.claimable, amount)?;
    balance.save()
}

fn current_unix_timestamp() -> Result<u64> {
    u64::try_from(Clock::get()?.unix_timestamp)
        .map_err(|_| error!(LeaguefunError::ArithmeticOverflow))
}

fn transfer_from_league<'info>(
    config: &Account<'info, Config>,
    league: &Account<'info, League>,
    source: &Account<'info, TokenAccount>,
    mint: &Account<'info, Mint>,
    destination: &Account<'info, TokenAccount>,
    token_program: &Program<'info, Token>,
    amount: u64,
) -> Result<()> {
    let config_key = config.key();
    let uuid = league.uuid;
    let bump = [league.bump];
    let signer_seeds: &[&[u8]] = &[
        LEAGUE_SEED,
        config_key.as_ref(),
        uuid.as_ref(),
        bump.as_ref(),
    ];
    transfer_checked(
        token_program,
        source,
        mint,
        destination,
        &league.to_account_info(),
        amount,
        config.payment_decimals,
        Some(signer_seeds),
    )
}

fn deployment_domain(
    network_genesis_hash: &[u8; 32],
    program: &Pubkey,
    config: &Pubkey,
) -> [u8; 32] {
    solana_keccak_hasher::hashv(&[
        &DEPLOYMENT_DOMAIN_TAG,
        &[DEPLOYMENT_DOMAIN_VERSION],
        &[SOLANA_FAMILY],
        network_genesis_hash,
        program.as_ref(),
        config.as_ref(),
    ])
    .to_bytes()
}

/// A program account the handler created or loaded itself, because the rent
/// vault, not a signer, pays for it. `save` writes it back with its discriminator.
struct Stored<'a, 'info, T: AccountSerialize> {
    info: &'a AccountInfo<'info>,
    value: Box<T>,
}

impl<T: AccountSerialize> Stored<'_, '_, T> {
    fn save(&self) -> Result<()> {
        let mut data = self.info.try_borrow_mut_data()?;
        let mut writer: &mut [u8] = &mut data;
        self.value.try_serialize(&mut writer)
    }
}

impl<T: AccountSerialize> std::ops::Deref for Stored<'_, '_, T> {
    type Target = T;
    fn deref(&self) -> &T {
        &self.value
    }
}

impl<T: AccountSerialize> std::ops::DerefMut for Stored<'_, '_, T> {
    fn deref_mut(&mut self) -> &mut T {
        &mut self.value
    }
}

struct RentVault<'info> {
    info: AccountInfo<'info>,
    system_program: AccountInfo<'info>,
    config: Pubkey,
    bump: [u8; 1],
}

impl<'info> RentVault<'info> {
    fn new(
        vault: &SystemAccount<'info>,
        config: Pubkey,
        bump: u8,
        system_program: &Program<'info, System>,
    ) -> Self {
        Self {
            info: vault.to_account_info(),
            system_program: system_program.to_account_info(),
            config,
            bump: [bump],
        }
    }

    /// Moves the rent `space` bytes need into `target` and makes it a program
    /// account. The vault keeps its own rent-exempt reserve, so an empty vault
    /// fails with RentVaultInsufficient rather than inside the system program.
    fn allocate(
        &self,
        target: &AccountInfo<'info>,
        target_seeds: &[&[u8]],
        space: usize,
    ) -> Result<()> {
        let rent = Rent::get()?;
        let required = rent.minimum_balance(space);
        let top_up = required.saturating_sub(target.lamports());
        let reserve = rent.minimum_balance(0);
        require!(
            self.info.lamports() >= checked_add(top_up, reserve)?,
            LeaguefunError::RentVaultInsufficient
        );
        let vault_seeds: &[&[u8]] = &[RENT_VAULT_SEED, self.config.as_ref(), &self.bump];
        if target.lamports() == 0 {
            return anchor_lang::system_program::create_account(
                CpiContext::new_with_signer(
                    self.system_program.key(),
                    anchor_lang::system_program::CreateAccount {
                        from: self.info.clone(),
                        to: target.clone(),
                    },
                    &[vault_seeds, target_seeds],
                ),
                required,
                space as u64,
                &crate::ID,
            );
        }
        // Someone sent lamports to the address first; top it up and claim it.
        if top_up > 0 {
            anchor_lang::system_program::transfer(
                CpiContext::new_with_signer(
                    self.system_program.key(),
                    anchor_lang::system_program::Transfer {
                        from: self.info.clone(),
                        to: target.clone(),
                    },
                    &[vault_seeds],
                ),
                top_up,
            )?;
        }
        anchor_lang::system_program::allocate(
            CpiContext::new_with_signer(
                self.system_program.key(),
                anchor_lang::system_program::Allocate {
                    account_to_allocate: target.clone(),
                },
                &[target_seeds],
            ),
            space as u64,
        )?;
        anchor_lang::system_program::assign(
            CpiContext::new_with_signer(
                self.system_program.key(),
                anchor_lang::system_program::Assign {
                    account_to_assign: target.clone(),
                },
                &[target_seeds],
            ),
            &crate::ID,
        )
    }

    /// Creates a new program account from the vault. An account that already
    /// exists fails, as Anchor's `init` does.
    fn create<'a, T>(
        &self,
        target: &'a AccountInfo<'info>,
        target_seeds: &[&[u8]],
        space: usize,
    ) -> Result<Stored<'a, 'info, T>>
    where
        T: AccountSerialize + AccountDeserialize,
    {
        require!(
            target.data_is_empty() && *target.owner == anchor_lang::system_program::ID,
            LeaguefunError::AccountAlreadyInitialized
        );
        self.allocate(target, target_seeds, space)?;
        let value = T::try_deserialize_unchecked(&mut &target.try_borrow_data()?[..])?;
        Ok(Stored {
            info: target,
            value: Box::new(value),
        })
    }

    /// Loads the program account at `target`, or creates it from the vault when
    /// it does not exist, as Anchor's `init_if_needed` does.
    fn load_or_create<'a, T>(
        &self,
        target: &'a AccountInfo<'info>,
        target_seeds: &[&[u8]],
        space: usize,
    ) -> Result<Stored<'a, 'info, T>>
    where
        T: AccountSerialize + AccountDeserialize,
    {
        if *target.owner == crate::ID {
            let value = T::try_deserialize(&mut &target.try_borrow_data()?[..])?;
            return Ok(Stored {
                info: target,
                value: Box::new(value),
            });
        }
        self.create(target, target_seeds, space)
    }

    /// Creates the league's payment-token account with the vault as payer.
    fn create_associated_token_account(
        &self,
        account: &AccountInfo<'info>,
        authority: &AccountInfo<'info>,
        mint: &AccountInfo<'info>,
        token_program: &AccountInfo<'info>,
        associated_token_program: &AccountInfo<'info>,
    ) -> Result<()> {
        let rent = Rent::get()?;
        require!(
            self.info.lamports()
                >= checked_add(
                    rent.minimum_balance(anchor_spl::token::TokenAccount::LEN),
                    rent.minimum_balance(0)
                )?,
            LeaguefunError::RentVaultInsufficient
        );
        let vault_seeds: &[&[u8]] = &[RENT_VAULT_SEED, self.config.as_ref(), &self.bump];
        anchor_spl::associated_token::create(CpiContext::new_with_signer(
            associated_token_program.key(),
            anchor_spl::associated_token::Create {
                payer: self.info.clone(),
                associated_token: account.clone(),
                authority: authority.clone(),
                mint: mint.clone(),
                system_program: self.system_program.clone(),
                token_program: token_program.clone(),
            },
            &[vault_seeds],
        ))
    }
}

struct CommonVoucherFields<'a> {
    operation: u8,
    config: &'a Config,
    program: Pubkey,
    config_key: Pubkey,
    wallet: Pubkey,
    expires_at: u64,
    referrer: Pubkey,
    referral_bps: u16,
}

fn append_common_voucher_fields(message: &mut Vec<u8>, fields: &CommonVoucherFields) {
    message.extend_from_slice(&AUTHORIZATION_TAG);
    message.push(AUTHORIZATION_VERSION);
    message.push(fields.operation);
    message.extend_from_slice(&fields.config.deployment_domain);
    message.extend_from_slice(fields.program.as_ref());
    message.extend_from_slice(fields.config_key.as_ref());
    message.extend_from_slice(fields.wallet.as_ref());
    message.extend_from_slice(fields.config.payment_mint.as_ref());
    message.extend_from_slice(&fields.expires_at.to_be_bytes());
    message.extend_from_slice(fields.referrer.as_ref());
    message.extend_from_slice(&fields.referral_bps.to_be_bytes());
}

fn create_voucher_message(
    config: &Config,
    program: Pubkey,
    config_key: Pubkey,
    wallet: Pubkey,
    args: &CreateLeagueArgs,
) -> Vec<u8> {
    let mut message = Vec::with_capacity(276);
    append_common_voucher_fields(
        &mut message,
        &CommonVoucherFields {
            operation: CREATE_OPERATION,
            config,
            program,
            config_key,
            wallet,
            expires_at: args.expires_at,
            referrer: args.referrer,
            referral_bps: args.referral_bps,
        },
    );
    message.extend_from_slice(&args.uuid);
    message.extend_from_slice(&args.entry_fee.to_be_bytes());
    message.extend_from_slice(&args.treasury_seed.to_be_bytes());
    message.extend_from_slice(&args.settlement_eligible_at.to_be_bytes());
    message
}

fn join_voucher_message(
    config: &Config,
    program: Pubkey,
    config_key: Pubkey,
    wallet: Pubkey,
    league: Pubkey,
    args: &JoinLeagueArgs,
) -> Vec<u8> {
    let mut message = Vec::with_capacity(276);
    append_common_voucher_fields(
        &mut message,
        &CommonVoucherFields {
            operation: JOIN_OPERATION,
            config,
            program,
            config_key,
            wallet,
            expires_at: args.expires_at,
            referrer: args.referrer,
            referral_bps: args.referral_bps,
        },
    );
    message.extend_from_slice(league.as_ref());
    message.extend_from_slice(&args.amount.to_be_bytes());
    message
}

fn verify_voucher_instruction(
    instructions: &AccountInfo,
    expected_signer: &[u8; 32],
    expected_message: &[u8],
) -> Result<()> {
    require!(
        get_stack_height() == TRANSACTION_LEVEL_STACK_HEIGHT,
        LeaguefunError::CrossProgramVoucherInvocation
    );
    let current_index = load_current_index_checked(instructions)?;
    require!(current_index > 0, LeaguefunError::InvalidEd25519Instruction);
    let current = load_instruction_at_checked(usize::from(current_index), instructions)?;
    require_keys_eq!(
        current.program_id,
        crate::ID,
        LeaguefunError::CrossProgramVoucherInvocation
    );
    let verification = load_instruction_at_checked(usize::from(current_index - 1), instructions)?;
    require_keys_eq!(
        verification.program_id,
        ED25519_PROGRAM_ID,
        LeaguefunError::InvalidEd25519Instruction
    );
    require!(
        verification.accounts.is_empty(),
        LeaguefunError::InvalidEd25519Instruction
    );
    verify_ed25519_data(&verification.data, expected_signer, expected_message)
}

fn verify_ed25519_data(
    data: &[u8],
    expected_signer: &[u8; 32],
    expected_message: &[u8],
) -> Result<()> {
    require!(
        data.len() >= ED25519_HEADER_LEN && data[0] == 1 && data[1] == 0,
        LeaguefunError::InvalidEd25519Instruction
    );
    let signature_offset = read_u16_le(data, 2)?;
    let signature_instruction_index = read_u16_le(data, 4)?;
    let public_key_offset = read_u16_le(data, 6)?;
    let public_key_instruction_index = read_u16_le(data, 8)?;
    let message_offset = read_u16_le(data, 10)?;
    let message_size = read_u16_le(data, 12)?;
    let message_instruction_index = read_u16_le(data, 14)?;
    require!(
        signature_instruction_index == u16::MAX
            && public_key_instruction_index == u16::MAX
            && message_instruction_index == u16::MAX,
        LeaguefunError::InvalidEd25519Instruction
    );
    require!(
        usize::from(message_size) == expected_message.len(),
        LeaguefunError::VoucherMessageMismatch
    );

    let signature_range = checked_range(signature_offset, ED25519_SIGNATURE_LEN, data.len())?;
    let public_key_range = checked_range(public_key_offset, ED25519_PUBLIC_KEY_LEN, data.len())?;
    let message_range = checked_range(message_offset, expected_message.len(), data.len())?;
    require!(
        ranges_are_disjoint(&signature_range, &public_key_range)
            && ranges_are_disjoint(&signature_range, &message_range)
            && ranges_are_disjoint(&public_key_range, &message_range),
        LeaguefunError::InvalidEd25519Instruction
    );
    require!(
        data[public_key_range] == expected_signer[..],
        LeaguefunError::VoucherSignerMismatch
    );
    require!(
        data[message_range] == expected_message[..],
        LeaguefunError::VoucherMessageMismatch
    );
    Ok(())
}

fn read_u16_le(data: &[u8], offset: usize) -> Result<u16> {
    let bytes = data
        .get(offset..offset + 2)
        .ok_or_else(|| error!(LeaguefunError::InvalidEd25519Instruction))?;
    Ok(u16::from_le_bytes([bytes[0], bytes[1]]))
}

fn checked_range(offset: u16, length: usize, data_len: usize) -> Result<std::ops::Range<usize>> {
    let start = usize::from(offset);
    let end = start
        .checked_add(length)
        .ok_or_else(|| error!(LeaguefunError::InvalidEd25519Instruction))?;
    require!(
        start >= ED25519_HEADER_LEN && end <= data_len,
        LeaguefunError::InvalidEd25519Instruction
    );
    Ok(start..end)
}

fn ranges_are_disjoint(left: &std::ops::Range<usize>, right: &std::ops::Range<usize>) -> bool {
    left.end <= right.start || right.end <= left.start
}

fn checked_add(left: u64, right: u64) -> Result<u64> {
    left.checked_add(right)
        .ok_or_else(|| error!(LeaguefunError::ArithmeticOverflow))
}

fn checked_sub(left: u64, right: u64) -> Result<u64> {
    left.checked_sub(right)
        .ok_or_else(|| error!(LeaguefunError::ArithmeticOverflow))
}

#[allow(clippy::too_many_arguments)]
fn transfer_checked<'info>(
    token_program: &Program<'info, Token>,
    from: &impl ToAccountInfo<'info>,
    mint: &Account<'info, Mint>,
    to: &impl ToAccountInfo<'info>,
    authority: &AccountInfo<'info>,
    amount: u64,
    decimals: u8,
    signer_seeds: Option<&[&[u8]]>,
) -> Result<()> {
    let accounts = TransferChecked {
        from: from.to_account_info(),
        mint: mint.to_account_info(),
        to: to.to_account_info(),
        authority: authority.clone(),
    };
    match signer_seeds {
        Some(seeds) => token::transfer_checked(
            CpiContext::new_with_signer(token_program.key(), accounts, &[seeds]),
            amount,
            decimals,
        ),
        None => token::transfer_checked(
            CpiContext::new(token_program.key(), accounts),
            amount,
            decimals,
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn account_sizes_include_discriminators() {
        let config = test_config();
        assert_eq!(serialize_account(&config).len(), Config::SPACE);
        assert_eq!(Config::SPACE, 310);
        let league = League {
            version: ACCOUNT_VERSION,
            config: Pubkey::default(),
            uuid: [0; 16],
            creator: Pubkey::default(),
            payment_mint: Pubkey::default(),
            league_vault: Pubkey::default(),
            entry_fee: 0,
            treasury_seed: 0,
            settlement_eligible_at: 0,
            state: LeagueState::Open,
            settled: false,
            pool: 0,
            root: [0; 32],
            total: 0,
            paid: 0,
            bump: 1,
        };
        assert_eq!(serialize_account(&league).len(), League::SPACE);
        let page = ClaimPage {
            version: ACCOUNT_VERSION,
            league: Pubkey::default(),
            page_index: 0,
            bitmap: [0; CLAIM_PAGE_BYTES],
            bump: 1,
        };
        assert_eq!(serialize_account(&page).len(), ClaimPage::SPACE);
        let balance = ReferralBalance {
            version: ACCOUNT_VERSION,
            config: Pubkey::default(),
            referrer: Pubkey::default(),
            claimable: 0,
            bump: 1,
        };
        assert_eq!(serialize_account(&balance).len(), ReferralBalance::SPACE);
    }

    #[test]
    fn checked_math_rejects_overflow() {
        assert!(checked_add(u64::MAX, 1).is_err());
        assert!(checked_sub(0, 1).is_err());
        assert_eq!(calculate_protocol_fee(10_000_000).unwrap(), 500_000);
        assert_eq!(calculate_referral_share(500_000, 5_000).unwrap(), 250_000);
    }

    #[test]
    fn deployment_domain_matches_shared_solana_vector() {
        let genesis = std::array::from_fn(|index| index as u8);
        let program = Pubkey::new_from_array(std::array::from_fn(|index| (index + 32) as u8));
        let config = Pubkey::new_from_array(std::array::from_fn(|index| (index + 64) as u8));
        let expected = [
            0xcf, 0x81, 0xe6, 0x41, 0x26, 0x32, 0xcc, 0x5d, 0x6e, 0x61, 0x28, 0x73, 0xc4, 0xfa,
            0x04, 0x7f, 0xe6, 0x7d, 0xdf, 0x17, 0xd9, 0xe7, 0x9f, 0x2c, 0x3f, 0xf6, 0x57, 0xe1,
            0xa5, 0x45, 0xd7, 0x3e,
        ];
        assert_eq!(deployment_domain(&genesis, &program, &config), expected);
    }

    #[test]
    fn ed25519_layout_binds_key_and_message() {
        let signer = [3; 32];
        let message = b"bound operation";
        let data = ed25519_data(signer, message);
        assert!(verify_ed25519_data(&data, &signer, message).is_ok());
        assert!(verify_ed25519_data(&data, &[4; 32], message).is_err());
        assert!(verify_ed25519_data(&data, &signer, b"wrong operation").is_err());
    }

    #[test]
    fn ed25519_layout_rejects_external_and_overlapping_offsets() {
        let signer = [3; 32];
        let message = b"bound operation";
        let mut external = ed25519_data(signer, message);
        external[4..6].copy_from_slice(&0_u16.to_le_bytes());
        assert!(verify_ed25519_data(&external, &signer, message).is_err());

        let mut overlapping = ed25519_data(signer, message);
        overlapping[10..12].copy_from_slice(&(ED25519_HEADER_LEN as u16).to_le_bytes());
        assert!(verify_ed25519_data(&overlapping, &signer, message).is_err());
    }

    #[test]
    fn authorization_messages_have_literal_tags_lengths_and_hashes() {
        assert_eq!(AUTHORIZATION_TAG, *b"league.fun/authorization/v4\0\0\0\0\0");
        let config = test_config();
        let create_args = CreateLeagueArgs {
            uuid: std::array::from_fn(|index| index as u8),
            entry_fee: 10_000_000,
            treasury_seed: 250_000_000,
            settlement_eligible_at: 2_000_001_000,
            referrer: Pubkey::default(),
            referral_bps: 0,
            expires_at: 2_000_000_000,
        };
        let join_args = JoinLeagueArgs {
            amount: 10_000_000,
            referrer: Pubkey::default(),
            referral_bps: 0,
            expires_at: 2_000_000_000,
        };
        let create = create_voucher_message(
            &config,
            Pubkey::new_from_array([0x20; 32]),
            Pubkey::new_from_array([0x30; 32]),
            Pubkey::new_from_array([0x40; 32]),
            &create_args,
        );
        let join = join_voucher_message(
            &config,
            Pubkey::new_from_array([0x20; 32]),
            Pubkey::new_from_array([0x30; 32]),
            Pubkey::new_from_array([0x40; 32]),
            Pubkey::new_from_array([0x60; 32]),
            &join_args,
        );
        assert_eq!(create.len(), 276);
        assert_eq!(join.len(), 276);
        for message in [&create, &join] {
            assert_eq!(message[..32], AUTHORIZATION_TAG);
            assert_eq!(message[32], AUTHORIZATION_VERSION);
        }
        assert_eq!(create[33], CREATE_OPERATION);
        assert_eq!(join[33], JOIN_OPERATION);
        assert_eq!(join[236..268], [0x60; 32]);
        assert_eq!(
            hex(&solana_keccak_hasher::hash(&create).to_bytes()),
            CREATE_MESSAGE_KECCAK
        );
        assert_eq!(
            hex(&solana_keccak_hasher::hash(&join).to_bytes()),
            JOIN_MESSAGE_KECCAK
        );

        let signer = [3; 32];
        let truncated_data = ed25519_data(signer, &create[..275]);
        assert!(verify_ed25519_data(&truncated_data, &signer, &create).is_err());
        let mut malformed_data = ed25519_data(signer, &create);
        malformed_data[0] = 2;
        assert!(verify_ed25519_data(&malformed_data, &signer, &create).is_err());
    }

    // Computed independently with cast; the server's voucher tests pin the same
    // message hashes.
    const CREATE_MESSAGE_KECCAK: &str =
        "05874a79a71b2380129e151298183ab20ff7dbac6f72e18319951458f0a958fe";
    const JOIN_MESSAGE_KECCAK: &str =
        "e51d2319450e9ff56a55ae80cc3d79452725109c86ce5599050c8699c305e44e";

    fn test_config() -> Config {
        Config {
            version: CONFIG_ACCOUNT_VERSION,
            config_id: [0; 32],
            network_genesis_hash: [0; 32],
            deployment_domain: [0x10; 32],
            admin: Pubkey::default(),
            maintainer: Pubkey::default(),
            settlement_authority: Pubkey::default(),
            voucher_signer: [0; 32],
            payment_mint: Pubkey::new_from_array([0x50; 32]),
            fee_recipient: Pubkey::default(),
            protocol_fee_bps: PROTOCOL_FEE_BPS,
            payment_decimals: PAYMENT_DECIMALS,
            paused: false,
            bump: 0,
            pro_price: 0,
        }
    }

    fn ed25519_data(public_key: [u8; 32], message: &[u8]) -> Vec<u8> {
        let public_key_offset = ED25519_HEADER_LEN as u16;
        let signature_offset = public_key_offset + ED25519_PUBLIC_KEY_LEN as u16;
        let message_offset = signature_offset + ED25519_SIGNATURE_LEN as u16;
        let mut data = Vec::with_capacity(usize::from(message_offset) + message.len());
        data.extend_from_slice(&[1, 0]);
        data.extend_from_slice(&signature_offset.to_le_bytes());
        data.extend_from_slice(&u16::MAX.to_le_bytes());
        data.extend_from_slice(&public_key_offset.to_le_bytes());
        data.extend_from_slice(&u16::MAX.to_le_bytes());
        data.extend_from_slice(&message_offset.to_le_bytes());
        data.extend_from_slice(&(message.len() as u16).to_le_bytes());
        data.extend_from_slice(&u16::MAX.to_le_bytes());
        data.extend_from_slice(&public_key);
        data.extend_from_slice(&[0; ED25519_SIGNATURE_LEN]);
        data.extend_from_slice(message);
        data
    }

    fn hex(bytes: &[u8]) -> String {
        bytes.iter().map(|byte| format!("{byte:02x}")).collect()
    }

    fn serialize_account<T: AccountSerialize>(account: &T) -> Vec<u8> {
        let mut bytes = Vec::new();
        account.try_serialize(&mut bytes).unwrap();
        bytes
    }
}
