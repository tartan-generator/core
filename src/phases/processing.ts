import {
    HandoffHandler,
    HandoffHandlerOutput,
} from "../types/handoff-handler.js";
import { TartanInput } from "../types/inputs.js";
import { ContextTreeNode, ProcessedNode } from "../types/nodes.js";
import { FullTartanContext } from "../types/tartan-context.js";
import fs from "fs/promises";
import { resolvePath } from "../inputs/resolve.js";
import path from "path";
import {
    SourceProcessor,
    SourceProcessorInput,
    SourceProcessorOutput,
} from "../types/source-processor.js";
import { minimatch } from "minimatch";
import { buffer } from "stream/consumers";
import { Readable } from "stream";
import { loadContextTreeNode } from "./discovery.js";
import { pipeline } from "node:stream/promises";
import { createWriteStream } from "node:fs";
import { Logger } from "pino";

const nullBuffer = Buffer.alloc(0);
const nullStream = new Readable({
    read() {
        this.push(null);
    },
});

export async function processNode(params: {
    node: ContextTreeNode;
    rootContext: FullTartanContext;
    /**
     * The directory the root node was loaded from.
     */
    sourceDirectory: string;
    /**
     * The base logger for derived nodes to use
     */
    baseLogger: Logger;
    /**
     * Whether this node is the root node.
     *
     * @default true
     */
    isRoot?: boolean;
    /**
     * Whether this node is derived during the processing phase
     *
     * @default false
     */
    derived?: boolean;
}): Promise<ProcessedNode> {
    const logger = params.node.logger.child({ phase: "processing" });
    const { node, rootContext, sourceDirectory, isRoot = true } = params;
    logger.debug("starting node processing");
    /*
     * Process child nodes.
     */
    logger.debug("processing children");
    const processedChildren: ProcessedNode[] = await Promise.all(
        node.children.map((child) =>
            processNode({
                node: child,
                rootContext: rootContext,
                sourceDirectory: sourceDirectory,
                isRoot: false,
                baseLogger: params.baseLogger,
            }),
        ),
    );

    logger.debug(`creating staging directory at ${node.stagingDirectory}`);
    await fs.mkdir(node.stagingDirectory, { recursive: true });

    if (node.type === "handoff" || node.type === "handoff.file") {
        /*
         * HANDOFF HANDLER
         */
        logger.debug(`Node is "handoff" type`);
        if (node.context.handoffHandler === undefined) {
            logger.error(
                `No handoff handler object for handoff node ${node.id} at ${node.path}`,
            );
            throw new Error(
                `No handoff handler object for handoff node ${node.id} at ${node.path}`,
            );
        }
        const handoffHandler: HandoffHandler =
            node.context.handoffHandler.value;

        // Execute handoff handler
        logger.trace(
            `handoff handler found at ${node.context.handoffHandler.url.pathname}`,
        );
        let output: HandoffHandlerOutput = {};
        if (handoffHandler.process) {
            logger.debug("executing handler's process function");
            try {
                output = await handoffHandler.process({
                    extraContext: node.context.extraContext,
                    extraParameters:
                        node.context.handoffHandler.url.searchParams,
                    nodePath: node.path,
                    stagingDirectory: node.stagingDirectory,
                    isRoot: isRoot,
                    isFile: node.type === "handoff.file",
                    logger: logger,
                });
            } catch (e) {
                logger.error(`process function failed: ${e}`);
                throw e;
            }
        } else {
            logger.debug("handler has no process function");
        }
        logger.trace(
            `Handoff handler outputted ${JSON.stringify(output, null, 4)}`,
        );

        // Return a ProcessedNode
        const phaseResult = {
            id: node.id,
            path: node.path,
            derived: params.derived ?? false,
            sourcePath: node.sourcePath,
            type: node.type,
            outputPath: output.outputPath,
            stagingDirectory: node.stagingDirectory,
            context: node.context,
            inheritableContext: node.inheritableContext,
            metadata: output.metadata ?? {},
            children: processedChildren,
            logger: params.node.logger,
        };
        logger.trace({ phaseResult });
        return phaseResult;
    } else {
        /*
         * SOURCE PROCESSOR
         */
        // find the source processor list to use
        let sourceProcessors: TartanInput<SourceProcessor>[];
        if (
            node.type === "page" ||
            node.type === "page.file" ||
            node.type === "container"
        ) {
            logger.trace(
                `node is a ${node.type}, using the regular source processor list`,
            );
            sourceProcessors = node.context.sourceProcessors ?? [];
        } else if (node.type === "asset") {
            logger.trace("node is an asset, using asset processor list");
            const match = Object.entries(
                node.context.assetProcessors ?? {},
            ).find(([glob]) => minimatch(path.basename(node.path), glob));
            if (match) {
                logger.trace(`matched glob ${match[0]}`);
                sourceProcessors = match[1];
            } else {
                logger.trace("no match found");
                sourceProcessors = [];
            }
        } else {
            logger.error(
                `invalid node type "${node.type}" for node ${node.id} at ${node.path}`,
            );
            throw new Error(
                `invalid node type "${node.type}" for node ${node.id} at ${node.path}`,
            );
        }
        logger.debug(
            `found ${sourceProcessors.length} source processors to use`,
        );

        if (node.sourcePath)
            logger.trace(
                `loading initial source from ${node.sourcePath.pathname}`,
            );
        /*
         * Set up all the transient params (passed from processor to processor)
         */
        const cumulative = {
            getSourceBuffer:
                node.type === "container"
                    ? async () => nullBuffer
                    : ((() =>
                          fs.readFile(
                              node.sourcePath!, // should only be undefined if node type is container
                          )) as SourceProcessorInput["getSourceBuffer"]),
            getSourceStream:
                node.type === "container"
                    ? async () => nullStream
                    : ((() =>
                          fs
                              .open(node.sourcePath!)
                              .then((handle) =>
                                  handle.createReadStream(),
                              )) as SourceProcessorInput["getSourceStream"]),
            sourceMetadata: {} as SourceProcessorInput["sourceMetadata"],
            outputPath: undefined as SourceProcessorInput["outputPath"],
            dependencies: [] as string[],
        };

        /*
         * Run all the source processors
         */
        let i = 0;
        for (const processor of sourceProcessors) {
            logger.trace(
                `running process function of processor ${i} (${processor.url.pathname})`,
            );
            if (processor.value.process) {
                try {
                    const output: SourceProcessorOutput =
                        await processor.value.process({
                            getSourceBuffer: cumulative.getSourceBuffer,
                            getSourceStream: cumulative.getSourceStream,
                            extraContext: node.context.extraContext,
                            pathParameters: processor.url.searchParams,
                            sourceMetadata: cumulative.sourceMetadata,
                            sourcePath: node.sourcePath,
                            outputPath: cumulative.outputPath,
                            isRoot,
                            children: processedChildren,
                            dependencies: cumulative.dependencies,
                            logger,
                        });

                    // update transient params again
                    if (node.type !== "container") {
                        const contents = output.processedContents;
                        cumulative.getSourceBuffer =
                            contents instanceof Buffer
                                ? async () => contents
                                : async () => buffer(contents as Readable);
                        cumulative.getSourceStream =
                            contents instanceof Readable
                                ? async () => contents
                                : async () => Readable.from(contents as Buffer);
                    }
                    cumulative.sourceMetadata = {
                        ...cumulative.sourceMetadata,
                        ...output.sourceMetadata,
                    };
                    cumulative.outputPath =
                        output.outputPath ?? cumulative.outputPath;
                    cumulative.dependencies = Array.from(
                        new Set(
                            cumulative.dependencies.concat(
                                (output.dependencies ?? []).map(
                                    // resolve relative to the source file
                                    (dependency) => {
                                        const pat = resolvePath(
                                            dependency,
                                            node.sourcePath
                                                ? path.dirname(
                                                      node.sourcePath.pathname,
                                                  )
                                                : node.type === "page"
                                                  ? path.resolve(
                                                        sourceDirectory,
                                                        node.path,
                                                    )
                                                  : path.dirname(
                                                        path.resolve(
                                                            sourceDirectory,
                                                            node.path,
                                                        ),
                                                    ),
                                            {
                                                "~source-directory":
                                                    sourceDirectory,
                                                "~this-node":
                                                    node.type === "page"
                                                        ? node.path
                                                        : path.dirname(
                                                              node.path,
                                                          ),
                                                "~source-processor":
                                                    path.dirname(
                                                        processor.url.pathname,
                                                    ),
                                            },
                                        ).pathname;
                                        return pat;
                                    },
                                ),
                            ),
                        ),
                    ); // ik this isn't efficient but it shouldn't matter
                } catch (e) {
                    logger.error(`processor ${i} failed: ${e}`);
                    throw e;
                }
            }
            i++;
        }

        logger.debug("finished executing all source processors");

        logger.debug("writing processed contents to staging directory");
        // write to output file
        // note: I considered using fs.copyFile if there were no source processors,
        // but that shouldn't drastically improve performance, and I feel like this is more maintainable.
        if (node.type !== "container") {
            await pipeline(
                await cumulative.getSourceStream(),
                createWriteStream(
                    path.join(node.stagingDirectory, "processed"),
                ),
            );
        }

        logger.debug(
            `loading ${cumulative.dependencies.length} derived children`,
        );
        const derivedChildren: ProcessedNode[] = await Promise.all(
            cumulative.dependencies.map((dependency) =>
                loadContextTreeNode({
                    directory: path.dirname(dependency),
                    filename: path.basename(dependency),
                    type: "asset",
                    rootContext: rootContext,
                    sourceDirectory: sourceDirectory,
                    parentContext: node.inheritableContext,
                    baseLogger: params.baseLogger,
                })
                    .then((node) => {
                        return node;
                    })
                    .then((node) =>
                        processNode({
                            node,
                            rootContext,
                            sourceDirectory: sourceDirectory,
                            isRoot: false,
                            baseLogger: params.baseLogger,
                            derived: true,
                        }),
                    ),
            ),
        );

        logger.debug("finished processing");
        const phaseResult = {
            id: node.id,
            path: node.path,
            derived: params.derived ?? false,
            sourcePath: node.sourcePath,
            type: node.type,
            outputPath: cumulative.outputPath,
            stagingDirectory: node.stagingDirectory,
            context: node.context,
            inheritableContext: node.inheritableContext,
            metadata: cumulative.sourceMetadata,
            children: processedChildren.concat(derivedChildren),
            logger: node.logger,
        };
        logger.trace({ phaseResult });
        return phaseResult;
    }
}
