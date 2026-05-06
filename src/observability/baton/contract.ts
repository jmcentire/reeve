// Re-export the BatonEvent contract definition from @stack/covenant.
// Originally lived here; relocated 2026-05-06 as part of the covenant
// extraction so MEA, Wander, and any other Exemplar consumer that
// emits Baton events binds to the same contract id + Zod schema +
// per-environment policy + budget.

export {
  BATON_EVENT_CONTRACT_ID,
  __test_resetBatonEventContractRegistration,
  registerBatonEventContract,
} from '@stack/covenant/contracts/reeve-baton-event.contract';
