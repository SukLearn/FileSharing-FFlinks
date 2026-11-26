import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from './client';
import type { ClientConfig, FileItem, Page, PublicListing, SharesResponse, User } from './types';

export const qk = {
  me: ['me'] as const,
  config: ['config'] as const,
  publicFiles: (sort: string, type: string, page: number) => ['files', 'public', sort, type, page] as const,
  file: (id: string) => ['files', 'one', id] as const,
  myFiles: (scope: string, sort: string, visibility: string, page: number) =>
    ['files', 'mine', scope, sort, visibility, page] as const,
  shared: ['files', 'shared'] as const,
  shares: (id: string) => ['shares', id] as const,
};

export function useMe() {
  return useQuery({
    queryKey: qk.me,
    queryFn: () => api<{ user: User | null }>('/auth/me'),
    staleTime: 60_000,
  });
}

export function useConfig() {
  return useQuery({
    queryKey: qk.config,
    queryFn: () => api<ClientConfig>('/config'),
    staleTime: 15_000,
    refetchInterval: 30_000,
  });
}

export function usePublicFiles(sort: string, type: string, page: number) {
  return useQuery({
    queryKey: qk.publicFiles(sort, type, page),
    queryFn: () => api<PublicListing>(`/files?sort=${sort}&type=${type}&page=${page}`),
    placeholderData: keepPreviousData,
    refetchInterval: 30_000,
  });
}

export function useFile(publicId: string) {
  return useQuery({
    queryKey: qk.file(publicId),
    queryFn: () => api<FileItem>(`/files/${encodeURIComponent(publicId)}`),
    retry: false,
  });
}

export function useMyFiles(scope: string, sort: string, visibility: string, page: number) {
  return useQuery({
    queryKey: qk.myFiles(scope, sort, visibility, page),
    queryFn: () => api<Page<FileItem>>(`/me/files?scope=${scope}&sort=${sort}&visibility=${visibility}&page=${page}`),
    placeholderData: keepPreviousData,
  });
}

export function useSharedWithMe() {
  return useQuery({ queryKey: qk.shared, queryFn: () => api<{ items: FileItem[] }>('/me/shared') });
}

export function useShares(publicId: string, enabled = true) {
  return useQuery({
    queryKey: qk.shares(publicId),
    queryFn: () => api<SharesResponse>(`/files/${encodeURIComponent(publicId)}/shares`),
    enabled,
  });
}

/** Clears every cached query after authentication changes. */
export function useAuthActions() {
  const qc = useQueryClient();
  const reset = async () => {
    qc.removeQueries({ predicate: (q) => q.queryKey[0] !== 'me' });
    await qc.invalidateQueries({ queryKey: qk.me });
  };
  const login = useMutation({
    mutationFn: (body: { identifier: string; password: string }) => api<{ user: User }>('/auth/login', { method: 'POST', body }),
    onSuccess: reset,
  });
  const register = useMutation({
    mutationFn: (body: { username: string; email: string; password: string }) =>
      api<{ user: User }>('/auth/register', { method: 'POST', body }),
    onSuccess: reset,
  });
  const logout = useMutation({
    mutationFn: () => api('/auth/logout', { method: 'POST' }),
    onSettled: reset,
  });
  return { login, register, logout, reset };
}

/** Invalidates file listings and storage figures after a change. */
export function useRefreshFiles() {
  const qc = useQueryClient();
  return () => {
    void qc.invalidateQueries({ queryKey: ['files'] });
    void qc.invalidateQueries({ queryKey: qk.config });
    void qc.invalidateQueries({ queryKey: ['admin'] });
  };
}
