import { loadContextTreeNode } from "./phases/discovery.js";
import { finalizeNode } from "./phases/finalizing.js";
import { outputNode } from "./phases/output.js";
import { processNode } from "./phases/processing.js";
import { resolveNode } from "./phases/resolving.js";
import {
    ContextTreeNode,
    FinalizedNode,
    OutputtedNode,
    ProcessedNode,
    ResolvedNode,
} from "./types/nodes.js";
import {
    SerializedContextTreeNode,
    SerializedFinalizedNode,
    SerializedOutputtedNode,
    SerializedProcessedNode,
    SerializedResolvedNode,
} from "./types/serialized.js";
import { FullTartanContext } from "./types/tartan-context.js";
import { Logger } from "pino";

export type SerializedBuildResult = {
    discovered: SerializedContextTreeNode;
    processed: SerializedProcessedNode;
    resolved: SerializedResolvedNode;
    finalized: SerializedFinalizedNode;
    outputted: SerializedOutputtedNode;
};
export type BuildResult = {
    discovered: ContextTreeNode;
    processed: ProcessedNode;
    resolved: ResolvedNode;
    finalized: FinalizedNode;
    outputted: OutputtedNode;
};

export type TartanConfig = {
    /**
     * The directory to load the root node from (will be loaded as a page)
     */
    sourceDirectory: string;
    /**
     * The directory to output the generated site to.
     */
    outputDirectory: string;
    /**
     * The context object for nodes to inherit from if not their parent.
     */
    rootContext: FullTartanContext;
};

/**
 * A helper function that calls each phase in sequence and returns the root ResolvedNode
 *
 * @argument sourceDirectory The directory to load the root node from (will be loaded as a page)
 * @argument outputDirectory The directory to output the generated site to.
 * @argument rootContext The context for nodes to inherit from if not their parent.
 */
export async function build(
    config: TartanConfig,
    /**
     * Logger for the build to use (logs will be suppressed if not provided)
     */
    baseLogger: Logger,
): Promise<BuildResult> {
    const { sourceDirectory, outputDirectory, rootContext } = config;
    const discovered: ContextTreeNode = await loadContextTreeNode({
        directory: sourceDirectory,
        rootContext: rootContext,
        baseLogger,
    });
    const processed: ProcessedNode = await processNode({
        node: discovered,
        rootContext: rootContext,
        sourceDirectory: sourceDirectory,
        baseLogger,
    });
    const resolved: ResolvedNode = resolveNode(processed);
    const finalized: FinalizedNode = await finalizeNode({
        node: resolved,
        sourceDirectory: sourceDirectory,
    });

    const outputted = await outputNode(finalized, outputDirectory);

    return {
        discovered,
        processed,
        resolved,
        finalized,
        outputted,
    };
}

// Export all the phases
export { finalizeNode } from "./phases/finalizing.js";
export { outputNode } from "./phases/output.js";
export { processNode } from "./phases/processing.js";
export { resolveNode } from "./phases/resolving.js";
export { loadContextTreeNode } from "./phases/discovery.js";

// Export all the types
export * from "./types/handoff-handler.js";
export * from "./types/source-processor.js";
export * from "./types/tartan-context.js";
export * from "./types/nodes.js";
export * from "./types/inputs.js";
export * from "./types/serialized.js";

// Other stuff to assist UIs
export { loadObject } from "./inputs/file-object.js"; // to load config and stuff
export { initializeContext } from "./inputs/context.js"; // to initialize root context
