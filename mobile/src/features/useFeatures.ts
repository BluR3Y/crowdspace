/**
 * @file features/useFeatures.ts
 * React hooks for consuming all feature modules in components.
 *
 * All hooks are reactive: they subscribe to the relevant EventBus and
 * trigger re-renders only when their specific data changes, avoiding
 * unnecessary renders across unrelated features.
 *
 * Usage pattern:
 *   const { features } = useMeshFeatures(keyPair)
 *
 *   // Direct messaging
 *   const { threads, send } = useDirectMessages(features)
 *   const { messages, send } = useDMThread(features, contactId)
 *
 *   // Groups
 *   const { groups, createGroup } = useGroups(features)
 *   const { thread, sendMessage } = useGroupThread(features, groupId)
 *
 *   // Locating
 *   const { contacts, startSearch } = useProximity(features)
 *
 *   // Files
 *   const { transfers, offerFile, acceptOffer } = useFileTransfer(features)
 */

import {
  useCallback, useEffect, useMemo, useRef, useState,
} from 'react'

import {
  MeshEngineOptions, KeyPair, Contact, generateIdentityKeyPair, useMesh,
} from '../mesh/index'
import { FeatureLayer }     from './FeatureLayer'
import {
  DMMessage, DMThread, FileOffer, FileTransferState, GroupMessage,
  GroupState, GroupThread, MessageStatus, ProximityContact,
} from './types'

// ─── Master hook — engine + feature layer ────────────────────────────────────

export interface UseMeshFeaturesResult {
  features:    FeatureLayer | null
  engineReady: boolean
  engineError?: string
}

/**
 * Primary hook. Creates and manages the MeshEngine + FeatureLayer lifecycle.
 * Mount once near the root of your app and pass `features` down via context.
 */
export function useMeshFeatures(
  keyPair: KeyPair,
  options?: MeshEngineOptions,
): UseMeshFeaturesResult {
  const { engine, status } = useMesh(keyPair, options)
  const featuresRef = useRef<FeatureLayer | null>(null)
  const [ready, setReady] = useState(false)

  useEffect(() => {
    if (!engine || !status.running) return

    const fl = new FeatureLayer(engine)
    fl.start()
    featuresRef.current = fl
    setReady(true)

    return () => {
      fl.stop()
      featuresRef.current = null
      setReady(false)
    }
  }, [engine, status.running])

  return {
    features:    featuresRef.current,
    engineReady: ready,
    engineError: status.error,
  }
}

// ─── Direct messaging hooks ───────────────────────────────────────────────────

export interface UseDirectMessagesResult {
  threads:      DMThread[]
  totalUnread:  number
  markRead:    (contactId: string) => void
}

/** All DM threads, re-renders when any thread updates */
export function useDirectMessages(features: FeatureLayer | null): UseDirectMessagesResult {
  const [threads, setThreads] = useState<DMThread[]>([])

  useEffect(() => {
    if (!features) return
    setThreads(features.dm.getAllThreads())

    const unsub = features.dm.events.on('thread:updated', () => {
      setThreads(features.dm.getAllThreads())
    })
    return unsub
  }, [features])

  const markRead = useCallback((contactId: string) => {
    features?.dm.markRead(contactId)
  }, [features])

  return {
    threads,
    totalUnread: threads.reduce((n, t) => n + t.unreadCount, 0),
    markRead,
  }
}

export interface UseDMThreadResult {
  messages:    DMMessage[]
  thread:      DMThread | null
  send:        (text: string) => Promise<void>
  react:       (messageId: string, emoji: string) => Promise<void>
  markRead:    () => void
}

/** A single DM thread with send and react actions */
export function useDMThread(
  features:  FeatureLayer | null,
  contactId: string,
): UseDMThreadResult {
  const [thread, setThread] = useState<DMThread | null>(null)

  useEffect(() => {
    if (!features || !contactId) return
    const t = features.dm.getThread(contactId)
    setThread({ ...t, messages: [...t.messages] })

    const unsub = features.dm.events.on('thread:updated', (updated) => {
      if (updated.contactId === contactId) {
        setThread({ ...updated, messages: [...updated.messages] })
      }
    })
    return unsub
  }, [features, contactId])

  const send = useCallback(async (text: string) => {
    await features?.dm.send(contactId, text)
  }, [features, contactId])

  const react = useCallback(async (messageId: string, emoji: string) => {
    await features?.dm.sendReaction(contactId, messageId, emoji)
  }, [features, contactId])

  const markRead = useCallback(() => {
    features?.dm.markRead(contactId)
  }, [features, contactId])

  return { messages: thread?.messages ?? [], thread, send, react, markRead }
}

// ─── Group chat hooks ─────────────────────────────────────────────────────────

export interface UseGroupsResult {
  groups:      GroupState[]
  createGroup: (name: string, memberIds: string[]) => Promise<GroupState | null>
  addMember:   (groupId: string, contactId: string) => Promise<void>
  leaveGroup:  (groupId: string) => Promise<void>
}

export function useGroups(features: FeatureLayer | null): UseGroupsResult {
  const [groups, setGroups] = useState<GroupState[]>([])

  useEffect(() => {
    if (!features) return
    setGroups(features.groups.getAllGroups())

    const u1 = features.groups.events.on('group:created', () => setGroups(features.groups.getAllGroups()))
    const u2 = features.groups.events.on('group:updated', () => setGroups(features.groups.getAllGroups()))
    return () => { u1(); u2() }
  }, [features])

  const createGroup = useCallback(async (name: string, memberIds: string[]) => {
    if (!features) return null
    return features.groups.createGroup(name, memberIds)
  }, [features])

  const addMember = useCallback(async (groupId: string, contactId: string) => {
    await features?.groups.addMember(groupId, contactId)
  }, [features])

  const leaveGroup = useCallback(async (groupId: string) => {
    await features?.groups.leaveGroup(groupId)
  }, [features])

  return { groups, createGroup, addMember, leaveGroup }
}

export interface UseGroupThreadResult {
  thread:      GroupThread | null
  messages:    GroupMessage[]
  sendMessage: (text: string) => Promise<void>
  react:       (messageId: string, emoji: string) => Promise<void>
  markRead:    () => void
}

export function useGroupThread(
  features: FeatureLayer | null,
  groupId:  string,
): UseGroupThreadResult {
  const [thread, setThread] = useState<GroupThread | null>(null)

  useEffect(() => {
    if (!features || !groupId) return
    const t = features.groups.getThread(groupId)
    setThread({ ...t, messages: [...t.messages] })

    const unsub = features.groups.events.on('message:new', (msg) => {
      if (msg.groupId !== groupId) return
      const updated = features.groups.getThread(groupId)
      setThread({ ...updated, messages: [...updated.messages] })
    })
    return unsub
  }, [features, groupId])

  const sendMessage = useCallback(async (text: string) => {
    await features?.groups.sendMessage(groupId, text)
  }, [features, groupId])

  const react = useCallback(async (messageId: string, emoji: string) => {
    await features?.groups.sendReaction(groupId, messageId, emoji)
  }, [features, groupId])

  const markRead = useCallback(() => {
    features?.groups.markRead(groupId)
  }, [features, groupId])

  return { thread, messages: thread?.messages ?? [], sendMessage, react, markRead }
}

// ─── Device locating hooks ────────────────────────────────────────────────────

export interface UseProximityResult {
  contacts:    ProximityContact[]
  startSearch: (contactId: string) => () => void
  getNearest:  () => ProximityContact[]
}

export function useProximity(features: FeatureLayer | null): UseProximityResult {
  const [contacts, setContacts] = useState<ProximityContact[]>([])

  useEffect(() => {
    if (!features) return
    const u1 = features.locator.events.on('proximity:update', () => {
      setContacts(features.locator.getProximityMap())
    })
    const u2 = features.locator.events.on('proximity:lost', () => {
      setContacts(features.locator.getProximityMap())
    })
    return () => { u1(); u2() }
  }, [features])

  const startSearch = useCallback((contactId: string) => {
    return features?.locator.startSearch(contactId) ?? (() => {})
  }, [features])

  const getNearest = useCallback(() => {
    return features?.locator.getNearestContacts() ?? []
  }, [features])

  return { contacts, startSearch, getNearest }
}

// ─── File transfer hooks ──────────────────────────────────────────────────────

export interface UseFileTransferResult {
  transfers:    FileTransferState[]
  pendingOffers: FileOffer[]
  offerFile:    (contactId: string, data: Uint8Array, name: string, mime?: string) => Promise<string | null>
  acceptOffer:  (transferId: string) => Promise<void>
  rejectOffer:  (transferId: string) => Promise<void>
  cancel:       (transferId: string) => Promise<void>
}

export function useFileTransfer(features: FeatureLayer | null): UseFileTransferResult {
  const [transfers, setTransfers]       = useState<FileTransferState[]>([])
  const [pendingOffers, setPendingOffers] = useState<FileOffer[]>([])

  useEffect(() => {
    if (!features) return
    const refresh = () => setTransfers(features.files.getActiveTransfers())
    const u1 = features.files.events.on('transfer:progress', refresh)
    const u2 = features.files.events.on('transfer:complete', refresh)
    const u3 = features.files.events.on('transfer:failed',   refresh)
    const u4 = features.files.events.on('offer:received', (offer) => {
      setPendingOffers(features.files.getPendingOffers())
    })
    return () => { u1(); u2(); u3(); u4() }
  }, [features])

  const offerFile = useCallback(async (
    contactId: string, data: Uint8Array, name: string, mime = 'application/octet-stream',
  ) => {
    if (!features) return null
    try { return await features.files.offerFile(contactId, data, name, mime) }
    catch (err) { console.error('[useFileTransfer]', err); return null }
  }, [features])

  const acceptOffer = useCallback(async (transferId: string) => {
    await features?.files.acceptOffer(transferId)
    setPendingOffers(features?.files.getPendingOffers() ?? [])
  }, [features])

  const rejectOffer = useCallback(async (transferId: string) => {
    await features?.files.rejectOffer(transferId)
    setPendingOffers(features?.files.getPendingOffers() ?? [])
  }, [features])

  const cancel = useCallback(async (transferId: string) => {
    await features?.files.cancel(transferId)
  }, [features])

  return { transfers, pendingOffers, offerFile, acceptOffer, rejectOffer, cancel }
}