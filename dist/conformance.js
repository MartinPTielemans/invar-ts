export class ConformanceError extends Error {
    flowName;
    kind;
    stepIndex;
    action;
    diffs;
    violatedInvariants;
    history;
    constructor(opts) {
        super(opts.message);
        this.name = "ConformanceError";
        this.flowName = opts.flowName;
        this.kind = opts.kind;
        this.stepIndex = opts.stepIndex;
        this.action = opts.action;
        this.diffs = opts.diffs;
        this.violatedInvariants = opts.violatedInvariants;
        this.history = opts.history;
    }
}
function isObservedSnapshot(value) {
    if (typeof value !== "object" || value === null)
        return false;
    const keys = Object.keys(value);
    return keys.length > 0 && keys.every((k) => k === "state" || k === "actors" || k === "records");
}
function diffState(expected, observed, prefix = "state") {
    const diffs = [];
    for (const [k, obsVal] of Object.entries(observed)) {
        if (obsVal === undefined)
            continue;
        const expVal = expected[k];
        if (expVal !== obsVal) {
            diffs.push({ field: `${prefix}.${k}`, expected: expVal, observed: obsVal });
        }
    }
    return diffs;
}
function diffCollection(expected, observed, rootLabel) {
    const diffs = [];
    for (const [group, obsList] of Object.entries(observed)) {
        if (!obsList)
            continue;
        const expList = expected[group];
        if (!expList) {
            diffs.push({ field: `${rootLabel}.${group}`, expected: undefined, observed: `[length ${obsList.length}]` });
            continue;
        }
        for (let i = 0; i < obsList.length; i++) {
            const obsRow = obsList[i];
            if (!obsRow)
                continue;
            const expRow = expList[i];
            if (!expRow) {
                diffs.push({ field: `${rootLabel}.${group}[${i}]`, expected: undefined, observed: JSON.stringify(obsRow) });
                continue;
            }
            for (const [field, obsVal] of Object.entries(obsRow)) {
                if (obsVal === undefined)
                    continue;
                if (expRow[field] !== obsVal) {
                    diffs.push({
                        field: `${rootLabel}.${group}[${i}].${field}`,
                        expected: expRow[field],
                        observed: obsVal,
                    });
                }
            }
        }
    }
    return diffs;
}
function fmtDiffs(diffs) {
    return diffs.map((d) => `${d.field}: expected ${JSON.stringify(d.expected)}, observed ${JSON.stringify(d.observed)}`).join("; ");
}
function fmtCall(action, opts) {
    const actor = opts?.actorIndex !== undefined ? `[#${opts.actorIndex}] ` : "";
    const args = opts?.args ? Object.entries(opts.args).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(", ") : "";
    return `${actor}${action}(${args})`;
}
export function createConformanceTracker(flow, options) {
    const history = [];
    const initRaw = (options?.params !== undefined ? flow.initUnchecked(options.params) : flow.initUnchecked());
    const initCheck = flow.checkInvariants(initRaw);
    if (!initCheck.ok) {
        throw new ConformanceError({
            flowName: flow.name,
            kind: "initial_invariant_violation",
            stepIndex: 0,
            violatedInvariants: initCheck.violated,
            history: [],
            message: `[${flow.name}] Initial state violates invariant(s): ${initCheck.violated.join(", ")}`,
        });
    }
    let current = initRaw;
    function checkObserved(observed, stepIndex, action, isInit = false) {
        const snap = isObservedSnapshot(observed)
            ? observed
            : { state: observed };
        if (snap.state) {
            const diffs = diffState(current.s, snap.state);
            if (diffs.length > 0) {
                throw new ConformanceError({
                    flowName: flow.name,
                    kind: isInit ? "initial_state_drift" : "state_drift",
                    stepIndex,
                    action,
                    diffs,
                    history: [...history],
                    message: `[${flow.name}] ${isInit ? "Initial state" : `Step #${stepIndex} (${action})`} drifted from verified model: ${fmtDiffs(diffs)}`,
                });
            }
        }
        if (snap.actors) {
            const diffs = diffCollection(current.actors, snap.actors, "actors");
            if (diffs.length > 0) {
                throw new ConformanceError({
                    flowName: flow.name,
                    kind: isInit ? "initial_state_drift" : "actor_drift",
                    stepIndex,
                    action,
                    diffs,
                    history: [...history],
                    message: `[${flow.name}] ${isInit ? "Initial actor state" : `Step #${stepIndex} (${action})`} drifted from verified model: ${fmtDiffs(diffs)}`,
                });
            }
        }
        if (snap.records) {
            const diffs = diffCollection(current.records, snap.records, "records");
            if (diffs.length > 0) {
                throw new ConformanceError({
                    flowName: flow.name,
                    kind: isInit ? "initial_state_drift" : "record_drift",
                    stepIndex,
                    action,
                    diffs,
                    history: [...history],
                    message: `[${flow.name}] ${isInit ? "Initial record state" : `Step #${stepIndex} (${action})`} drifted from verified model: ${fmtDiffs(diffs)}`,
                });
            }
        }
    }
    if (options?.initialObserved) {
        checkObserved(options.initialObserved, 0, undefined, true);
    }
    return {
        flowName: flow.name,
        state: () => current,
        history: () => [...history],
        record(action, opts) {
            const stepIndex = history.length + 1;
            const stepOpts = opts?.args !== undefined || opts?.actorIndex !== undefined
                ? { ...(opts.args !== undefined ? { args: opts.args } : {}), ...(opts.actorIndex !== undefined ? { actorIndex: opts.actorIndex } : {}) }
                : undefined;
            const allowed = stepOpts !== undefined
                ? flow.can(current, action, stepOpts)
                : flow.can(current, action);
            if (!allowed) {
                throw new ConformanceError({
                    flowName: flow.name,
                    kind: "unexpected_transition",
                    stepIndex,
                    action,
                    history: [...history],
                    message: `[${flow.name}] Step #${stepIndex}: real code executed ${fmtCall(action, opts)}, but the verified model forbids it from status=${JSON.stringify(current.s.status)} (state=${JSON.stringify(current.s)})`,
                });
            }
            const next = (stepOpts !== undefined
                ? flow.stepUnchecked(current, action, stepOpts)
                : flow.stepUnchecked(current, action));
            const inv = flow.checkInvariants(next);
            if (!inv.ok) {
                throw new ConformanceError({
                    flowName: flow.name,
                    kind: "invariant_violation",
                    stepIndex,
                    action,
                    violatedInvariants: inv.violated,
                    history: [...history],
                    message: `[${flow.name}] Step #${stepIndex}: ${fmtCall(action, opts)} violated invariant(s): ${inv.violated.join(", ")}`,
                });
            }
            current = next;
            history.push({
                index: stepIndex,
                action,
                ...(opts?.actorIndex !== undefined ? { actorIndex: opts.actorIndex } : {}),
                ...(opts?.args !== undefined ? { args: opts.args } : {}),
                outcome: "accepted",
            });
            if (opts?.observed) {
                checkObserved(opts.observed, stepIndex, action);
            }
            return current;
        },
        expectRejected(action, opts) {
            const stepIndex = history.length + 1;
            const stepOpts = opts?.args !== undefined || opts?.actorIndex !== undefined
                ? { ...(opts.args !== undefined ? { args: opts.args } : {}), ...(opts.actorIndex !== undefined ? { actorIndex: opts.actorIndex } : {}) }
                : undefined;
            const allowed = stepOpts !== undefined
                ? flow.can(current, action, stepOpts)
                : flow.can(current, action);
            if (allowed) {
                throw new ConformanceError({
                    flowName: flow.name,
                    kind: "expected_rejection_but_allowed",
                    stepIndex,
                    action,
                    history: [...history],
                    message: `[${flow.name}] Step #${stepIndex}: real code rejected ${fmtCall(action, opts)}, but the verified model allowed it from status=${JSON.stringify(current.s.status)}`,
                });
            }
            history.push({
                index: stepIndex,
                action,
                ...(opts?.actorIndex !== undefined ? { actorIndex: opts.actorIndex } : {}),
                ...(opts?.args !== undefined ? { args: opts.args } : {}),
                outcome: "rejected",
            });
        },
        assertMatches(observed) {
            const inv = flow.checkInvariants(current);
            if (!inv.ok) {
                throw new ConformanceError({
                    flowName: flow.name,
                    kind: "invariant_violation",
                    stepIndex: history.length,
                    violatedInvariants: inv.violated,
                    history: [...history],
                    message: `[${flow.name}] Current state violates invariant(s): ${inv.violated.join(", ")}`,
                });
            }
            checkObserved(observed, history.length, history[history.length - 1]?.action);
        },
    };
}
export function verifyTrace(flow, input) {
    try {
        const tracker = createConformanceTracker(flow, {
            params: input.params,
            initialObserved: input.initialObserved,
        });
        for (const step of input.steps) {
            if (step.rejected) {
                tracker.expectRejected(step.action, {
                    args: step.args,
                    actorIndex: step.actorIndex,
                });
            }
            else {
                tracker.record(step.action, {
                    args: step.args,
                    actorIndex: step.actorIndex,
                    observed: step.observed,
                });
            }
        }
        return {
            ok: true,
            stepsChecked: input.steps.length,
            finalState: tracker.state(),
            history: tracker.history(),
        };
    }
    catch (err) {
        if (err instanceof ConformanceError) {
            return {
                ok: false,
                error: err,
                stepIndex: err.stepIndex,
                kind: err.kind,
                message: err.message,
                diffs: err.diffs,
                violatedInvariants: err.violatedInvariants,
                history: err.history,
            };
        }
        throw err;
    }
}
export function assertTraceConforms(flow, input) {
    const result = verifyTrace(flow, input);
    if (!result.ok)
        throw result.error;
    return result.finalState;
}
//# sourceMappingURL=conformance.js.map