#![allow(unexpected_cfgs)]

use anchor_lang::prelude::*;
use anchor_lang::solana_program::{
    instruction::{AccountMeta, Instruction},
    program::invoke,
};

declare_id!("6NZhMNkbGuWAb94fg661oR8xsBCvhczzMosEFP5fLPZM");

#[program]
pub mod voucher_cpi_attacker {
    use super::*;

    pub fn forward<'info>(ctx: Context<'info, Forward<'info>>, data: Vec<u8>) -> Result<()> {
        let accounts = ctx
            .remaining_accounts
            .iter()
            .map(|account| {
                if account.is_writable {
                    AccountMeta::new(*account.key, account.is_signer)
                } else {
                    AccountMeta::new_readonly(*account.key, account.is_signer)
                }
            })
            .collect();
        let instruction = Instruction {
            program_id: ctx.accounts.target_program.key(),
            accounts,
            data,
        };
        let mut infos = ctx.remaining_accounts.to_vec();
        infos.push(ctx.accounts.target_program.to_account_info());
        invoke(&instruction, &infos)?;
        Ok(())
    }
}

#[derive(Accounts)]
pub struct Forward<'info> {
    /// CHECK: The test supplies the program under attack.
    pub target_program: UncheckedAccount<'info>,
}
