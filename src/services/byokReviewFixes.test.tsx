import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, renderHook } from '@testing-library/react';
import '@testing-library/jest-dom';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('../lib/supabase', () => ({ supabase: { functions: { invoke } } }));

import { aiApi } from './api';
import { AIProvider, useAI } from '../contexts/AIContext';
import { OpenAIKeySettings } from '../components/OpenAIKeySettings';
import { clearOpenAIAuth, getOpenAIAuth, saveOpenAIAuth, OpenAIKeyRequiredError, OpenAIKeyRejectedError } from '../lib/openaiKey';

beforeEach(() => {
  localStorage.clear();
  invoke.mockReset();
});
afterEach(() => vi.restoreAllMocks());

describe('missing key reaches the user (no placeholder results)', () => {
  it('AI context rethrows the missing-key error instead of faking a score or suggestions', async () => {
    const wrapper = ({ children }: { children: React.ReactNode }) => <AIProvider>{children}</AIProvider>;
    const { result } = renderHook(() => useAI(), { wrapper });
    await expect(result.current.scoreContact({ id: 'c1', firstName: 'Ada' } as never)).rejects.toBeInstanceOf(OpenAIKeyRequiredError);
    await expect(result.current.generateTaskSuggestions('plan a call')).rejects.toBeInstanceOf(OpenAIKeyRequiredError);
    await expect(result.current.generateMeetingAgenda('QBR', [])).rejects.toBeInstanceOf(OpenAIKeyRequiredError);
    await expect(result.current.predictDealSuccess('c1', 1000)).rejects.toBeInstanceOf(OpenAIKeyRequiredError);
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe('score cache follows the key', () => {
  it('does not serve a cached score after the key is removed, and drops it when the key changes', async () => {
    saveOpenAIAuth({ apiKey: 'sk-abcdefgh1234' });
    invoke.mockResolvedValue({ data: { score: 70, reasoning: 'r', nextBestAction: 'n' }, error: null });
    const contact = { id: 'c1', firstName: 'Ada' };
    await aiApi.scoreContact(contact);
    await aiApi.scoreContact(contact);
    expect(invoke).toHaveBeenCalledTimes(1); // cached while the key is unchanged
    clearOpenAIAuth();
    await expect(aiApi.scoreContact(contact)).rejects.toBeInstanceOf(OpenAIKeyRequiredError);
    saveOpenAIAuth({ apiKey: 'sk-abcdefgh1234', model: 'other-model' });
    await aiApi.scoreContact(contact);
    expect(invoke).toHaveBeenCalledTimes(2); // new settings, fresh score
  });
});

describe('key settings card', () => {
  it('a model-only save in a stale tab does not write a removed key back', () => {
    saveOpenAIAuth({ apiKey: 'sk-abcdefgh1234' });
    render(<OpenAIKeySettings />);
    localStorage.clear(); // removed in another tab: no event reaches this one
    fireEvent.change(screen.getByLabelText('OpenAI model'), { target: { value: 'gpt-x' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save key' }));
    expect(getOpenAIAuth()).toBeNull();
    expect(screen.getByText(/does not look like an OpenAI key/)).toBeInTheDocument();
  });

  it('says the key is still saved when the browser refuses to remove it', () => {
    saveOpenAIAuth({ apiKey: 'sk-abcdefgh1234' });
    render(<OpenAIKeySettings />);
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    fireEvent.click(screen.getByRole('button', { name: 'Remove key' }));
    expect(screen.getByText(/still saved/)).toBeInTheDocument();
    expect(screen.queryByText(/Key removed/)).toBeNull();
    expect(getOpenAIAuth()).not.toBeNull();
  });
});

describe('a rejected key reaches the user too', () => {
  it('is classified by the API layer and rethrown by the AI context (no mock results)', async () => {
    saveOpenAIAuth({ apiKey: 'sk-abcdefgh1234' });
    const rejected = () => ({
      data: null,
      error: { message: 'non-2xx', context: new Response(JSON.stringify({ error: 'OpenAI rejected your API key. Check the key in Settings.' }), { status: 500 }) }
    });
    invoke.mockImplementation(async () => rejected());
    await expect(aiApi.composeEmail({}, 'x')).rejects.toBeInstanceOf(OpenAIKeyRejectedError);
    const wrapper = ({ children }: { children: React.ReactNode }) => <AIProvider>{children}</AIProvider>;
    const { result } = renderHook(() => useAI(), { wrapper });
    await expect(result.current.generateTaskSuggestions('plan a call')).rejects.toBeInstanceOf(OpenAIKeyRejectedError);
    await expect(result.current.predictDealSuccess('c1', 5000)).rejects.toBeInstanceOf(OpenAIKeyRejectedError);
  });

  it('maps the server missing-key code to the required-key error', async () => {
    saveOpenAIAuth({ apiKey: 'sk-abcdefgh1234' });
    invoke.mockResolvedValue({
      data: null,
      error: { message: 'non-2xx', context: new Response(JSON.stringify({ error: 'OpenAI key required: add your own key in Settings', code: 'OPENAI_KEY_REQUIRED' }), { status: 503 }) }
    });
    await expect(aiApi.composeEmail({}, 'x')).rejects.toBeInstanceOf(OpenAIKeyRequiredError);
  });
});
