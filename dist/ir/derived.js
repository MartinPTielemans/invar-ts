/**
 * Derived Annotations, Proof Lattice, Diagnostics & Report IR (`irVersion: 1`).
 *
 * Imports ONLY `./facts.js` — zero external or `typescript` dependencies.
 */
export const PROOF_TIER_RANK = {
    VIOLATED: 0,
    OPAQUE: 1,
    UNCHECKED: 1,
    SEQUENTIAL: 2,
    RUNTIME: 3,
    PROVEN: 4,
};
/** Returns the weakest proof tier under the total preorder (tie-break: `OPAQUE` before `UNCHECKED`). */
export function weakestProofTier(tiers) {
    if (tiers.length === 0)
        return "UNCHECKED";
    let worst = tiers[0];
    for (let i = 1; i < tiers.length; i++) {
        const next = tiers[i];
        const rNext = PROOF_TIER_RANK[next];
        const rWorst = PROOF_TIER_RANK[worst];
        if (rNext < rWorst) {
            worst = next;
        }
        else if (rNext === rWorst && next === "OPAQUE" && worst === "UNCHECKED") {
            worst = "OPAQUE";
        }
    }
    return worst;
}
//# sourceMappingURL=derived.js.map