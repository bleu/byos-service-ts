# Debit collection accounting

Status: accepted

Spec: docs/shared/design-document.md#penalties
      https://bleu.github.io/byos-docs/design-document#penalties

## Context

The Escrow can collect less than the requested debit when collateral runs out.
Receipt success alone therefore cannot establish how much BYOS recovered. The
service must preserve the original liability and the loss without creating debt
or undermining ADR-0016's durable single-transaction recovery protocol.

## Decision

Use the Escrow's debit event as collection evidence. Persist recovered amount and
shortfall on the durable operation before finalizing its source, while keeping
the requested amount unchanged. Trust the contract's arithmetic invariant rather
than duplicating that check in the service.

Complete a confirmed partial collection, including buffer batches. Record the
shortfall as a BYOS loss rather than collecting it again after a top-up. Reuse the
same transaction receipt during worker recovery. Keep historical collection
fields unknown instead of inferring evidence that was never recorded.

Financial audit amounts describe recovered funds; attach requested amount and
shortfall separately. Optional metadata permits historical queued jobs to drain
without rewriting their payloads.

## Consequences

- Database migration 0018 adds nullable collection evidence without changing
  frozen liability, retry state, signed bytes, or historical audit records.
- A successful receipt lacking matching event evidence cannot complete a debit.
- Notifications and admin collection totals reflect recovered funds and expose
  recorded losses separately.
- This extends ADR-0016 and preserves the no-debt policy in ADR-0003.
