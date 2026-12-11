// Public research engine facade preserving 41 ordered keys.
import {DEFAULTS, config, requestConfig, price, binId, cvar} from './engine/numeric.mjs';
import {newState, balances, nav, hodl, reportAt} from './engine/accounting.mjs';
import {reference, classify, marketAdmission, referenceUncertainty} from './engine/market.mjs';
import {risk, exitExposure, bidCap, liquidation} from './engine/risk.mjs';
import {weights, planBins, applyAction} from './engine/liquidity.mjs';
import {swap, event, submit, executePending} from './engine/events.mjs';
import {forecast} from './engine/forecast.mjs';
import {compareWithHold, evaluate} from './engine/evaluation.mjs';
import {candidatePlans, decide, selectByUtility} from './engine/decision.mjs';
import {run, compare, createSession, analyzeRequest} from './engine/session.mjs';
import {demo, opportunities, evaluateSamples, scenarioSuite, optimizeSamples} from './engine/experiments.mjs';

export const createResearchEngine = () => ({ DEFAULTS, config, requestConfig, candidatePlans, selectByUtility,
  compareWithHold, price, binId, cvar, newState, balances, nav, hodl, reportAt, reference, classify, marketAdmission,
  referenceUncertainty, risk, exitExposure, bidCap, weights, planBins, applyAction, swap, event, submit,
  executePending, forecast, evaluate, decide, liquidation, run, compare, demo, opportunities, createSession,
  analyzeRequest, evaluateSamples, scenarioSuite, optimizeSamples });
export const Engine = createResearchEngine();
