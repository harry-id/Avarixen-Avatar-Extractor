"use strict";

// Bounded worker task implementations for lightweight OBJ/rig analysis.
//
// Keeping these in backend/worker/ (and resolving sibling modules via paths
// relative to this directory) keeps the worker self-contained for future
// deploy/backend syncs. Only the explicit task types below are accepted so a
// malformed job cannot invoke arbitrary behavior in the worker.

const rig = require("../auto-rig");
const { renameObjGroups } = require("../obj-utils");

const TASK_TYPES = Object.freeze([
    "convert",
    "parts",
    "fbxHeadGroups",
    "renameGroups",
    "rigSummary"
]);

const TASK_SET = new Set(TASK_TYPES);

function isTaskType(task) {
    return typeof task === "string" && TASK_SET.has(task);
}

function headGroupNames(info) {
    const groups = info && Array.isArray(info.groups) ? info.groups : [];
    return groups
        .filter(
            (group) =>
                !/^handle/i.test(group.name) &&
                (group.part === "Head" || /^head$/i.test(group.name))
        )
        .map((group) => group.name);
}

async function runTask(task, job) {
    switch (task) {
        case "parts":
            return {
                info: rig.getPartInfo(job.assetDir, job.options || {})
            };

        case "fbxHeadGroups": {
            const info = rig.getPartInfo(job.assetDir, {});
            return { groups: headGroupNames(info) };
        }

        case "renameGroups": {
            try {
                const info = rig.getPartInfo(job.assetDir, { hint: job.hint });
                const renames = Object.create(null);

                for (const group of info.groups) {
                    if (group.name.startsWith("Player") && group.part) {
                        // Spaces are group separators in OBJ, so Left Arm -> LeftArm.
                        renames[group.name] = group.part.replace(/\s+/g, "");
                    }
                }

                return {
                    result: {
                        objText: info.rigType
                            ? renameObjGroups(job.objText, renames)
                            : job.objText,
                        rigType: info.rigType || null,
                        compatibility: info.compatibility || null
                    }
                };
            } catch (error) {
                return {
                    result: {
                        objText: job.objText,
                        rigType: null,
                        compatibility: null
                    },
                    warning: `Body-part renaming skipped: ${error.message}`
                };
            }
        }

        case "rigSummary": {
            try {
                const info = rig.getPartInfo(job.assetDir, {
                    hint: job.hint || undefined
                });
                return {
                    rigType: info.rigType || null,
                    compatibility: info.compatibility || null
                };
            } catch {
                // Corrupt/partial cache still serves files with unknown rig metadata.
                return { rigType: null, compatibility: null };
            }
        }

        default: {
            const error = new Error(`Unknown worker task: ${String(task)}`);
            error.name = "UnknownTaskError";
            error.code = "EUNKNOWNTASK";
            throw error;
        }
    }
}

module.exports = {
    TASK_TYPES,
    isTaskType,
    headGroupNames,
    runTask
};
