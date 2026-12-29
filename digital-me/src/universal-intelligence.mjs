// A finite local reference mission, not a second scheduler or an execution grant.
// No caller-supplied code, URLs, providers, files, credentials or production state.
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { listWorldKnowledgeSources, prepareRegisteredKnowledgeCandidate } from './world-knowledge.mjs';
import { prepareKnowledgeClaimReview } from './knowledge-claim-review.mjs';
import { evaluateThermalRelaxation } from './physics-thermal-reference.mjs';
import { modelQuantumReadoutNoise } from './quantum-readout-noise.mjs';
import { evaluateSiliconCrystalDensity, compareSyntheticNeuronModels } from './materials-neuroscience.mjs';
import { evaluateAnswerAgreement } from '../../src/lib/ai/answer-evidence.mjs';
import { selectNextResearchRound } from '../../src/lib/research-experiment-rounds.ts';
import { formatMemoryBundle, memoryRevisionSha256, parseMemoryBundle, upgradeMemoryRecord } from '../../src/lib/memory/memory-record-v2.ts';
import { recallMemory } from '../../src/lib/memory/memory-recall.ts';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const bytesDigest = value => createHash('sha256').update(value).digest('hex');
const AS_OF = '2026-12-29T00:00:00.000Z';
const THEN = '2026-12-28T00:00:00.000Z';
const DAY = 86400000;
const D = 'digital-me/src/';
const definitions = [
  ['knowledge', 'P0', 'Universal Knowledge Intelligence', [D+'world-knowledge.mjs', D+'knowledge-claim-review.mjs'], 'Permitted acquisition, source rights, semantic verification and durable admission'],
  ['mathematics', 'P0', 'Mathematical Intelligence', [D+'physics-thermal-reference.mjs', D+'quantum-readout-noise.mjs'], 'General symbolic algebra, formal proofs and independent solver corpus'],
  ['science', 'P0', 'Scientific Intelligence', [D+'knowledge-claim-review.mjs', 'src/lib/research-experiment-rounds.ts'], 'Authenticated independent review, reproducible external experiments and research lifecycle'],
  ['quantum', 'P0', 'Quantum Intelligence', [D+'knowledge-compute.mjs', D+'quantum-measurement.mjs', D+'quantum-readout-noise.mjs'], 'Independent ideal simulator, gate noise, OpenQASM and authorized physical QPU'],
  ['neural-ai', 'P0', 'Neural and AI Intelligence', ['src/lib/ai/answer-evidence.mjs', 'src/lib/ai/orchestrator.ts', 'services/neural/app/runtime.py'], '16 account-specific zero-cost live inference checks, independent semantic evaluation, models and egress'],
  ['materials', 'P1', 'Molecular and Materials Intelligence', [D+'materials-neuroscience.mjs'], 'Benign molecule representation and general materials library integration'],
  ['neuroscience', 'P1', 'Neuroscience Intelligence', [D+'materials-neuroscience.mjs'], 'Independent abstract simulator and bounded network/learning experiments'],
  ['physics', 'P1', 'Physical Intelligence', [D+'physics-thermal-reference.mjs'], 'Broader analytical and numerical benchmarks for benign systems'],
  ['data', 'P1', 'Data Intelligence', ['src/lib/memory/memory-record-v2.ts', 'src/lib/memory/memory-recall.ts', 'src/lib/memory/postgres-memory-history.ts'], 'Scoped transactional persistence, verified backup/restore, cross-agent restart and capacity gates'],
];
const domainCatalog = Object.freeze(definitions.map(([id, priority, name, methods, remaining]) => Object.freeze({
  id, priority, name, methods: Object.freeze(methods), remaining,
  executionAuthorized: false, liveVerified: false, independentlyVerified: false,
})));
export function listIntelligenceDomains() { return domainCatalog; }

function contribution(id, input, result, passed, sourceRefs, resourceConsumption) {
  const domain = domainCatalog.find(item => item.id === id);
  if (!domain) throw new Error('unknown reference domain');
  return {
    ...domain, evidenceClassification: passed ? 'OFFLINE_TEST_PASSED' : 'NOT_VERIFIED',
    inputSha256: digest(input), outputSha256: digest(result), sourceRefs, result,
    resourceConsumption, externalSpendUsd: 0,
  };
}

/** Independently reproducible nine-domain fixture. No source bytes are acquired;
 * memory is constructed from synthetic data and remains in-process. Success of
 * each narrow reference check is evaluated, not inferred from overall execution.
 */
export function runUniversalIntelligenceReference() {
  if (arguments.length !== 0) throw new Error('fixed reference accepts no external parameters');
  const thermalInput = {initialKelvin:320,ambientKelvin:300,relaxationPerSecond:0.1,durationSeconds:10,steps:100,absoluteToleranceKelvin:0.11};
  const thermal = evaluateThermalRelaxation(thermalInput);
  const quantumInput = {circuit:{qubits:2,gates:[{op:'H',target:0},{op:'CX',control:0,target:1}]},flipProbability:0.1};
  const quantum = modelQuantumReadoutNoise(quantumInput);
  const expected = [0.41,0.09,0.09,0.41];
  const maxProbabilityError = Math.max(...quantum.probabilities.map((value,index) => Math.abs(value-expected[index])));
  const quantumPass = maxProbabilityError <= 1e-12 && Math.abs(quantum.probabilityTotal-1) <= 1e-12;
  const thermalPass = thermal.analyticalAgreementWithinTolerance && thermal.comparisonBoundSatisfied && thermal.monotonicExcess;

  // The two observations are deliberately synthetic and contradictory. URLs
  // bind catalog scope only, not actual content, license or independent authors.
  const first = {sourceId:'microsoft-learn',sourceUrl:'https://learn.microsoft.com/en-us/docs/',observedAt:THEN,
    sourceBytes:Buffer.from('synthetic thermal fixture A'),note:'Synthetic thermal fixture supports the model.'};
  const second = {sourceId:'google-research',sourceUrl:'https://research.google/',observedAt:THEN,
    sourceBytes:Buffer.from('synthetic thermal fixture B'),note:'Synthetic thermal fixture contradicts the model.'};
  const observations = [{claimId:'thermal-reference',position:'SUPPORTS',observation:first},
    {claimId:'thermal-reference',position:'CONTRADICTS',observation:second}];
  const claim = prepareKnowledgeClaimReview(observations,AS_OF,DAY);
  const sourceRefs = [first.sourceUrl,second.sourceUrl];
  const catalog = listWorldKnowledgeSources();
  const coverage = {referenceCount:catalog.length,organizations:new Set(catalog.map(item=>item.organization)).size,
    catalogCategories:new Set(catalog.flatMap(item=>item.domains)).size,scope:'REFERENCE_ONLY',liveAcquired:0};
  const knowledgePass = claim.inputCount === 2 && claim.distinctMemoryCandidateCount === 2 &&
    claim.acquisitionAuthorized === false && claim.persistenceAuthorized === false;
  const conflict = claim.claimReviews[0]?.reviewDisposition === 'CONFLICTING_LABELS_REVIEW_REQUIRED';

  // Reuse the scientific shortlist, refuse promotion in the absence of an
  // authenticated independent reviewer. This fixture cannot invent approval.
  const researchInput = [{id:'thermal-reference',producerId:'synthetic-fixture',status:'completed',effect:'read-only',score:0,
    inputSha256:thermal.inputSha256,outputSha256:digest(thermal),sourceRefs:['fixture:thermal-reference'],
    methodRef:D+'physics-thermal-reference.mjs',paidCostUsd:0}];
  const shortlist = selectNextResearchRound(researchInput);
  const sciencePass = conflict && shortlist.selected.length === 0 && shortlist.notSelected[0]?.reason === 'review-not-independent';

  // The canonical portable-memory path is exercised with two synthetic revisions.
  // Classification and scope are fixture literals, never real admission authority.
  const scoped = {tenantId:'reference-fixture',subjectId:'offline-science'};
  const candidate = prepareRegisteredKnowledgeCandidate(first).memoryCandidate;
  const original = {...upgradeMemoryRecord({...scoped,...candidate,content:'Synthetic obsolete thermal result.',sourceRef:'fixture:thermal-reference',
    status:'NOT VERIFIED',version:1,createdAt:THEN,updatedAt:THEN}),classification:'public'};
  const revised = {...original,version:2,updatedAt:AS_OF,content:'Synthetic corrected thermal result.',supersedesSha256:memoryRevisionSha256(original)};
  const bundle = formatMemoryBundle([revised,original]);
  const snapshot = {bundle,sha256:bytesDigest(bundle),nextAfterKey:null};
  const scope = {...scoped,allowedClassifications:['public']};
  const restored = parseMemoryBundle(bundle,scoped.tenantId,scoped.subjectId);
  const recall = recallMemory(snapshot,scope,{query:'corrected',limit:1,maxBytes:2048},new Date(AS_OF));
  const stale = recallMemory(snapshot,scope,{query:'obsolete'},new Date(AS_OF));
  let foreignScopeDenied=false;
  try { recallMemory(snapshot,{...scope,tenantId:'unrelated-fixture'},{query:'corrected'},new Date(AS_OF)); }
  catch { foreignScopeDenied=true; }
  const dataPass = restored.length === 2 && formatMemoryBundle(restored).equals(bundle) && recall.evidence.length === 1 &&
    recall.evidence[0].version === 2 && recall.evidence[0].revisionSha256 === memoryRevisionSha256(revised) && stale.evidence.length === 0 && foreignScopeDenied;
  const recallEvidence = {bundleSha256:snapshot.sha256,bundleBytes:bundle.byteLength,recordRevisions:restored.length,
    citedRevisionSha256:recall.evidence[0]?.revisionSha256 ?? null,staleResults:stale.evidence.length,foreignScopeDenied,
    persistenceAuthorized:false};

  // Synthetic provider labels compare the cited correction, not real inference.
  const answerText = recall.evidence[0]?.quote ?? '';
  const answers = {expectedProviderCount:2,responses:['openai','meta'].map(provider=>({provider,text:answerText,
    completion:{status:'complete',reason:'stop'}}))};
  const agreement = evaluateAnswerAgreement(answers);
  const insufficient = evaluateAnswerAgreement({expectedProviderCount:2,responses:answers.responses.slice(0,1)});
  const aiPass = dataPass && agreement.agreementStatus === 'EXACT_AGREEMENT' && agreement.verified === false &&
    agreement.consensusRequiresHumanReview === true && insufficient.agreementRatio === null;
  const material = evaluateSiliconCrystalDensity();
  const materialPass = material.comparison.withinRoundedDensityTolerance && material.comparison.withinMolarVolumeTolerance;
  const neuronInput = {timeConstantSteps:2,threshold:0.6,drives:[1,1,1,0,1,1]};
  const neuron = compareSyntheticNeuronModels(neuronInput);
  const neuronPass = JSON.stringify(neuron.spikeIndices) === '[1,5]' && JSON.stringify(neuron.statelessActivationIndices) === '[0,1,2,4,5]';
  const result = [
    contribution('knowledge', {synthetic:true,sourceRefs}, {coverage,claimReviews:claim.claimReviews},knowledgePass,sourceRefs,{observations:2,referenceCount:catalog.length}),
    contribution('mathematics',{thermalInput,quantumInput},{absoluteThermalErrorKelvin:thermal.absoluteErrorKelvin,maxProbabilityError},thermalPass && quantumPass,['fixture:analytical-reference'],{thermalSteps:thermal.stepsExecuted,basisStates:quantum.resourceEstimate.basisStates}),
    contribution('science',researchInput,{conflictPreserved:conflict,reviewRejected:shortlist.notSelected},sciencePass,sourceRefs,{experiments:1,labels:2}),
    contribution('quantum',quantumInput,{probabilities:quantum.probabilities,maxProbabilityError,hardwareExecuted:false},quantumPass,['fixture:bell-analytic'],quantum.resourceEstimate),
    contribution('neural-ai',{syntheticProviderLabels:2,citedRevision:recallEvidence.citedRevisionSha256},{agreement,insufficient,liveProviderCalls:0},aiPass,['fixture:memory-citation'],{responseLabels:2}),
    contribution('materials',{reference:'silicon'}, {computed:material.computed,comparison:material.comparison},materialPass,material.reference.sourceRefs,{unitCells:1}),
    contribution('neuroscience',neuronInput,{spikeIndices:neuron.spikeIndices,statelessActivationIndices:neuron.statelessActivationIndices,biologicalEquivalenceClaimed:false},neuronPass,['fixture:dimensionless-neuron'],{steps:neuron.steps,stateTraceValues:neuron.stateTraceValues}),
    contribution('physics',thermalInput,{numericalKelvin:thermal.numericalKelvin,analyticalKelvin:thermal.analyticalKelvin,absoluteErrorKelvin:thermal.absoluteErrorKelvin},thermalPass,['fixture:thermal-reference'],{steps:thermal.stepsExecuted}),
    contribution('data',{syntheticScope:scoped,recordRevisions:2},recallEvidence,dataPass,['fixture:thermal-reference'],{bundleBytes:bundle.byteLength,recordRevisions:restored.length}),
  ];
  return {
    schema:'glorifier.universal-intelligence-reference.v1',fixture:'fixed-synthetic-and-published-reference-comparisons',
    domains:result,referenceChecksPassed:result.filter(item=>item.evidenceClassification==='OFFLINE_TEST_PASSED').length,
    totalReferenceChecks:domainCatalog.length,reportSha256:digest(result),coverage,
    executionAuthorized:false,persistenceAuthorized:false,publicationAuthorized:false,independentlyVerified:false,
    liveVerified:false,providerCalls:0,externalSpendUsd:0,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 2) throw new Error('fixed reference accepts no external arguments');
  const report = runUniversalIntelligenceReference();
  console.log(JSON.stringify(report,null,2));
  if (report.referenceChecksPassed !== report.totalReferenceChecks) process.exitCode=1;
}
