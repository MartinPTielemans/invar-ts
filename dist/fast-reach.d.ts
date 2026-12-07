import { type ActionInstance, type ParsedFlow } from "./parser.js";
type Val = string | number | boolean;
/** Sound ~0.1ms concrete BFS reachability witness search; misses fall back to Z3. */
export declare function findFastReachableTransitions(flow: ParsedFlow, actionInstances: ActionInstance[], maxDepth: number, maxStates?: number, assume?: Record<string, Val>): Map<string, number>;
export {};
//# sourceMappingURL=fast-reach.d.ts.map