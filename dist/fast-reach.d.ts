import { type ActionInstance, type ParsedFlow } from "./parser.js";
/** Sound ~0.1ms concrete BFS reachability witness search; misses fall back to Z3. */
export declare function findFastReachableTransitions(flow: ParsedFlow, actionInstances: ActionInstance[], maxDepth: number, maxStates?: number): Map<string, number>;
//# sourceMappingURL=fast-reach.d.ts.map