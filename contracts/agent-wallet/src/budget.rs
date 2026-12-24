//! Spending limits per token. A budget starts over when its period ends.

use crate::{
    config,
    types::{Budget, Error, Key},
};
use soroban_sdk::{Address, Env};

pub fn get(env: &Env, token: Address) -> Option<Budget> {
    let mut budget: Budget = env.storage().instance().get(&Key::Budget(token))?;
    let now = env.ledger().timestamp();
    if now >= budget.resets_at {
        budget.spent = 0;
        budget.remaining = budget.limit;
        budget.resets_at = now.saturating_add(budget.period_secs);
    }
    Some(budget)
}

/// Changing a limit keeps what the agent has already spent in this period.
pub fn set(env: &Env, token: Address, limit: i128, period_secs: u64) -> Result<(), Error> {
    config::require_owner(env);
    if limit < 0 || period_secs == 0 {
        return Err(Error::NotAllowed);
    }
    let now = env.ledger().timestamp();
    let previous = get(env, token.clone());
    let spent = previous.as_ref().map_or(0, |budget| budget.spent);
    let resets_at = previous.map_or(now.saturating_add(period_secs), |budget| budget.resets_at);
    let budget = Budget {
        limit,
        period_secs,
        spent,
        remaining: (limit - spent).max(0),
        resets_at,
    };
    env.storage().instance().set(&Key::Budget(token), &budget);
    Ok(())
}

pub fn spend(env: &Env, token: Address, amount: i128) -> Result<(), Error> {
    let mut budget = get(env, token.clone()).ok_or(Error::NoBudget)?;
    budget.spent = budget
        .spent
        .checked_add(amount)
        .filter(|spent| *spent <= budget.limit)
        .ok_or(Error::BudgetExceeded)?;
    budget.remaining = budget.limit - budget.spent;
    env.storage().instance().set(&Key::Budget(token), &budget);
    Ok(())
}
