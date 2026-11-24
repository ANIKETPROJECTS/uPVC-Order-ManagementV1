import { randomUUID } from "node:crypto";
import {
  CreateInstallationTeamBody,
  CreateInstallationTeamResponse,
  DeleteInstallationTeamParams,
  ListInstallationTeamsResponse,
  ListInstallationUsersResponse,
  UpdateInstallationTeamBody,
  UpdateInstallationTeamParams,
  UpdateInstallationTeamResponse,
} from "@workspace/api-zod";
import { Router, type Response } from "express";
import {
  getInstallationTeams,
  getInstallations,
  getMongoDb,
  runWithMongoTransactionIfSupported,
  type InstallationSubteamDocument,
  type InstallationTeamDocument,
} from "../lib/mongo";
import {
  getInstallationActor,
  listEligibleInstallationUsers,
  resolveEligibleInstallationMembers,
} from "./installation-access";

const router = Router();

class TeamConflict extends Error {}
class TeamValidationError extends Error {}

function normalizeName(value: string) {
  return value.trim();
}

function normalizeIds(values: string[]) {
  return [...new Set(values)];
}

function teamResponse(team: InstallationTeamDocument) {
  return {
    id: team._id,
    name: team.name,
    phone: team.phone ?? "",
    memberIds: team.memberIds,
    manualMembers: team.manualMembers ?? [],
    subteams: team.subteams.map((subteam) => ({
      id: subteam._id,
      name: subteam.name,
      memberIds: subteam.memberIds,
    })),
    createdAt: team.createdAt,
    updatedAt: team.updatedAt,
  };
}

async function validateMembers(
  db: Awaited<ReturnType<typeof getMongoDb>>,
  memberIds: string[],
  manualMembers: Array<{ id: string; name: string; phone: string }>,
) {
  const manualIds = new Set<string>();
  for (const member of manualMembers) {
    member.name = normalizeName(member.name);
    member.phone = member.phone.trim();
    if (!member.id.startsWith("manual-") || !member.name) {
      throw new TeamValidationError("Enter a name for each manually added team member.");
    }
    if (manualIds.has(member.id)) {
      throw new TeamValidationError("Each manually added member must be unique.");
    }
    manualIds.add(member.id);
  }
  if (memberIds.some((id) => !manualIds.has(id)) &&
      !await resolveEligibleInstallationMembers(db, memberIds.filter((id) => !manualIds.has(id)))) {
    throw new TeamValidationError("Choose active users who have Installation access.");
  }
  if (memberIds.length !== new Set(memberIds).size ||
      memberIds.some((id) => id.startsWith("manual-") && !manualIds.has(id)) ||
      manualMembers.some((member) => !memberIds.includes(member.id))) {
    throw new TeamValidationError("Choose each team member only once.");
  }
}

function normalizeSubteams(
  inputs: Array<{ id?: string; name: string; memberIds: string[] }>,
  teamMemberIds: string[],
  existing?: InstallationTeamDocument,
): InstallationSubteamDocument[] {
  const parentMembers = new Set(teamMemberIds);
  const seenIds = new Set<string>();
  const seenNames = new Set<string>();
  const existingById = new Map((existing?.subteams ?? []).map((item) => [item._id, item]));

  return inputs.map((input) => {
    const name = normalizeName(input.name);
    const nameLower = name.toLocaleLowerCase();
    const memberIds = normalizeIds(input.memberIds);
    if (!name) throw new TeamValidationError("Subdivision names cannot be blank.");
    if (seenNames.has(nameLower)) throw new TeamValidationError("Subdivision names must be unique within a team.");
    if (memberIds.length !== input.memberIds.length) {
      throw new TeamValidationError("Choose each subdivision member only once.");
    }
    if (memberIds.some((id) => !parentMembers.has(id))) {
      throw new TeamValidationError("Subdivision members must also belong to the parent installation team.");
    }

    const oldSubteam = input.id ? existingById.get(input.id) : undefined;
    if (input.id && (!oldSubteam || seenIds.has(input.id))) {
      throw new TeamValidationError("One of the subdivisions is no longer part of this team. Refresh and try again.");
    }
    const id = oldSubteam?._id ?? randomUUID();
    seenIds.add(id);
    seenNames.add(nameLower);
    return { _id: id, name, nameLower, memberIds };
  });
}

function sendTeamError(res: Response, error: unknown) {
  if (error instanceof TeamValidationError) {
    res.status(400).json({ error: error.message });
    return true;
  }
  if (error instanceof TeamConflict) {
    res.status(409).json({ error: error.message });
    return true;
  }
  return false;
}

router.get("/installation/users", async (req, res): Promise<void> => {
  const actor = await getInstallationActor(req, res, "edit");
  if (!actor) return;
  const db = await getMongoDb();
  const users = await listEligibleInstallationUsers(db);
  res.json(ListInstallationUsersResponse.parse(users));
});

router.get("/installation/teams", async (req, res): Promise<void> => {
  const actor = await getInstallationActor(req, res, "view");
  if (!actor) return;
  const db = await getMongoDb();
  const teams = await getInstallationTeams(db).find().sort({ nameLower: 1 }).toArray();
  res.json(ListInstallationTeamsResponse.parse(teams.map(teamResponse)));
});

router.post("/installation/teams", async (req, res): Promise<void> => {
  const parsed = CreateInstallationTeamBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  const actor = await getInstallationActor(req, res, "edit");
  if (!actor) return;

  const db = await getMongoDb();
  try {
    const name = normalizeName(parsed.data.name);
    const nameLower = name.toLocaleLowerCase();
    const memberIds = normalizeIds(parsed.data.memberIds);
    if (!name) throw new TeamValidationError("Team names cannot be blank.");
    if (memberIds.length !== parsed.data.memberIds.length) {
      throw new TeamValidationError("Choose each installation team member only once.");
    }
    const manualMembers = parsed.data.manualMembers.map((member) => ({ ...member }));
    await validateMembers(db, memberIds, manualMembers);
    const subteams = normalizeSubteams(parsed.data.subteams, memberIds);
    if (await getInstallationTeams(db).findOne({ nameLower })) {
      throw new TeamConflict("An installation team with that name already exists.");
    }

    const now = new Date();
    const team: InstallationTeamDocument = {
      _id: randomUUID(),
      name,
      nameLower,
      phone: parsed.data.phone.trim(),
      memberIds,
      manualMembers,
      subteams,
      createdBy: actor.id,
      createdAt: now,
      updatedBy: actor.id,
      updatedAt: now,
    };
    await getInstallationTeams(db).insertOne(team);
    res.status(201).json(CreateInstallationTeamResponse.parse(teamResponse(team)));
  } catch (error) {
    if (sendTeamError(res, error)) return;
    throw error;
  }
});

router.patch("/installation/teams/:id", async (req, res): Promise<void> => {
  const params = UpdateInstallationTeamParams.safeParse(req.params);
  const parsed = UpdateInstallationTeamBody.safeParse(req.body);
  if (!params.success || !parsed.success) {
    res.status(400).json({ error: !params.success ? params.error.message : parsed.success ? "" : parsed.error.message });
    return;
  }
  const actor = await getInstallationActor(req, res, "edit");
  if (!actor) return;

  const db = await getMongoDb();
  try {
    const teams = getInstallationTeams(db);
    const existing = await teams.findOne({ _id: params.data.id });
    if (!existing) {
      res.status(404).json({ error: "Installation team not found." });
      return;
    }
    const name = normalizeName(parsed.data.name);
    const nameLower = name.toLocaleLowerCase();
    const memberIds = normalizeIds(parsed.data.memberIds);
    if (!name) throw new TeamValidationError("Team names cannot be blank.");
    if (memberIds.length !== parsed.data.memberIds.length) {
      throw new TeamValidationError("Choose each installation team member only once.");
    }
    const manualMembers = parsed.data.manualMembers.map((member) => ({ ...member }));
    await validateMembers(db, memberIds, manualMembers);
    const subteams = normalizeSubteams(parsed.data.subteams, memberIds, existing);
    if (await teams.findOne({ _id: { $ne: existing._id }, nameLower })) {
      throw new TeamConflict("An installation team with that name already exists.");
    }

    const retainedSubteamIds = new Set(subteams.map((subteam) => subteam._id));
    const removedSubteams = existing.subteams.filter((subteam) => !retainedSubteamIds.has(subteam._id));

    const updatedAt = new Date();
    const update = {
      name,
      nameLower,
      phone: parsed.data.phone.trim(),
      memberIds,
      manualMembers,
      subteams,
      updatedBy: actor.id,
      updatedAt,
    };
    await runWithMongoTransactionIfSupported(async (session) => {
      if (removedSubteams.length) {
        await getInstallations(db).updateMany(
          {
            teamId: existing._id,
            subteamId: { $in: removedSubteams.map((subteam) => subteam._id) },
            installationStatus: { $ne: "installed" },
          },
          {
            $unset: {
              teamId: "",
              teamNameSnapshot: "",
              subteamId: "",
              subteamNameSnapshot: "",
              shareToken: "",
            },
            $set: { assignedMembers: [], updatedBy: actor.id, updatedAt },
          },
          { session },
        );
      }
      await teams.updateOne({ _id: existing._id }, { $set: update }, { session });
    });
    const updated = await teams.findOne({ _id: existing._id });
    if (!updated) {
      res.status(404).json({ error: "Installation team not found." });
      return;
    }
    res.json(UpdateInstallationTeamResponse.parse(teamResponse(updated)));
  } catch (error) {
    if (sendTeamError(res, error)) return;
    throw error;
  }
});

router.delete("/installation/teams/:id", async (req, res): Promise<void> => {
  const params = DeleteInstallationTeamParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }
  const actor = await getInstallationActor(req, res, "edit");
  if (!actor) return;

  const db = await getMongoDb();
  const teams = getInstallationTeams(db);
  const team = await teams.findOne({ _id: params.data.id });
  if (!team) {
    res.status(404).json({ error: "Installation team not found." });
    return;
  }
  try {
    await runWithMongoTransactionIfSupported(async (session) => {
      await getInstallations(db).updateMany(
        { teamId: team._id, installationStatus: { $ne: "installed" } },
        {
          $unset: {
            teamId: "",
            teamNameSnapshot: "",
            subteamId: "",
            subteamNameSnapshot: "",
            shareToken: "",
          },
          $set: {
            assignedMembers: [],
            updatedBy: actor.id,
            updatedAt: new Date(),
          },
        },
        { session },
      );
      const result = await teams.deleteOne({ _id: team._id }, { session });
      if (result.deletedCount !== 1) {
        throw new TeamConflict("Installation team changed before it could be deleted.");
      }
    });
  } catch (error) {
    if (sendTeamError(res, error)) return;
    throw error;
  }
  res.status(204).send();
});

export default router;
