-- The guild blacklist (spec 5.13): same-faction players the guild warns each other about.
-- The names come in the Bounty Pack (schema 5; Pack.lua keeps them by name). You're warned,
-- with "<name> is on the guild blacklist", when one invites you, when you're in a group with
-- one, and in their tooltip. Nothing is ever done for you: no auto-decline, no kick.
local _, ns = ...
local L = ns.L

local CROSS = "Interface\\TargetingFrame\\UI-RaidTargetingIcon_7"

-- The listed name for a player's name, or nil. Names from the game may come as "First",
-- "First-Surname" or "First Surname" (spec 23 item 32): a dash before any space is the gap,
-- and a bare first name matches when exactly one listed name starts with it.
function ns.BlacklistMatch(name)
  local pack = BountyLineDB and BountyLineDB.pack
  local list = pack and pack.blacklist
  if not list or type(name) ~= "string" or ns.IsSecret(name) or name == "" then return nil end
  if not name:find(" ") then name = name:gsub("%-", " ", 1) end
  local key = ns.NameKey(name)
  if list[key] then return list[key] end
  if key:find(" ") then return nil end
  local found
  for k, listed in pairs(list) do
    if k:match("^%S+") == key then
      if found then return nil end -- two people with that first name: don't guess
      found = listed
    end
  end
  return found
end

-- On your own faction: the list is about players you can group with.
local function sameFaction(unit)
  local theirs, mine = UnitFactionGroup(unit), UnitFactionGroup("player")
  if ns.IsSecret(theirs) or not theirs then return true end -- unknown: a group member is always yours
  return theirs == mine
end

function ns.BlacklistWarn(name)
  local text = L.BLACKLIST_WARN:format(name)
  if RaidNotice_AddMessage and RaidWarningFrame then RaidNotice_AddMessage(RaidWarningFrame, text, ChatTypeInfo.RAID_WARNING) end
  ns.Sound("sighting")
  ns.Print(text)
end

-- An invite: name as the game gives it; the inviter's GUID (newer clients) gives the full name.
function ns.BlacklistInvite(name, inviterGUID)
  local hit = ns.BlacklistMatch(name)
  if not hit and inviterGUID and GetPlayerInfoByGUID and not ns.IsSecret(inviterGUID) then
    local ok, _, _, _, _, _, first, surname = pcall(GetPlayerInfoByGUID, inviterGUID)
    if ok and type(first) == "string" and not ns.IsSecret(first) and first ~= "" then
      local full = first
      if type(surname) == "string" and not ns.IsSecret(surname) and surname ~= "" then full = first .. " " .. surname end
      hit = ns.BlacklistMatch(full)
    end
  end
  if hit then ns.BlacklistWarn(hit) end
  return hit
end

-- In a group: each listed member once, until you leave the group.
local warned = {}
function ns.BlacklistGroup()
  if not (IsInGroup and IsInGroup()) then
    warned = {}
    return {}
  end
  local raid = IsInRaid and IsInRaid()
  local prefix = raid and "raid" or "party"
  local count = raid and GetNumGroupMembers() or GetNumSubgroupMembers()
  local hits = {}
  for i = 1, count do
    local unit = prefix .. i
    if UnitExists(unit) and not UnitIsUnit(unit, "player") and sameFaction(unit) then
      local hit = ns.BlacklistMatch(ns.FullName(unit))
      if hit and not warned[hit] then
        warned[hit] = true
        hits[#hits + 1] = hit
        ns.BlacklistWarn(hit)
      end
    end
  end
  return hits
end

-- /bl blacklist
function ns.PrintBlacklist()
  local pack = BountyLineDB.pack
  local names = {}
  for _, name in pairs(pack and pack.blacklist or {}) do names[#names + 1] = name end
  table.sort(names)
  if #names == 0 then return ns.Print(pack and L.BLACKLIST_EMPTY or L.NO_PACK) end
  ns.Print(L.BLACKLIST_HEADER:format(#names))
  DEFAULT_CHAT_FRAME:AddMessage("  " .. table.concat(names, ", "))
end

local function onTooltip(tooltip)
  if (BountyLineDB.settings or {}).tooltip == false or not tooltip.GetUnit then return end
  local _, unit = tooltip:GetUnit()
  if not unit or ns.IsSecret(unit) or not UnitIsPlayer(unit) or not sameFaction(unit) then return end
  if ns.BlacklistMatch(ns.FullName(unit)) then tooltip:AddLine(("|T%s:0|t %s"):format(CROSS, L.TOOLTIP_BLACKLIST), 1, 0.2, 0.2) end
end

local events = CreateFrame("Frame")
events:RegisterEvent("PLAYER_LOGIN")
events:RegisterEvent("PARTY_INVITE_REQUEST")
events:RegisterEvent("GROUP_ROSTER_UPDATE")
events:SetScript("OnEvent", function(_, event, ...)
  if event == "PLAYER_LOGIN" then
    if TooltipDataProcessor and Enum and Enum.TooltipDataType then
      TooltipDataProcessor.AddTooltipPostCall(Enum.TooltipDataType.Unit, function(tooltip) pcall(onTooltip, tooltip) end)
    end
    ns.BlacklistGroup() -- logged in while grouped
  elseif event == "PARTY_INVITE_REQUEST" then
    local name, _, _, _, _, _, inviterGUID = ...
    if BountyLineDB.settings and BountyLineDB.settings.debugKills then ns.Print(("invite from: %s"):format(tostring(name))) end
    ns.BlacklistInvite(name, inviterGUID)
  else
    ns.BlacklistGroup()
  end
end)
