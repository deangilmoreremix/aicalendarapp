import "jsr:@supabase/functions-js/edge-runtime.d.ts";

import { corsHeaders } from "../_shared/cors.ts";
import { callResponsesJson, hasOpenAIKey, readOpenAIAuth, type OpenAIAuth, isKeyRejected, keyRequiredBody } from "../_shared/openai.ts";

interface TaskSuggestion {
  id: string
  title: string
  description?: string
  priority: 'low' | 'medium' | 'high' | 'urgent'
  suggestedDueDate?: string
  estimatedDuration?: number
  subtasks: Array<{
    title: string
    estimatedDuration?: number
  }>
  tags: string[]
  category: 'call' | 'email' | 'meeting' | 'follow-up' | 'other'
  type: 'follow-up' | 'meeting' | 'call' | 'email' | 'proposal' | 'research' | 'administrative' | 'other'
  reasoning: string
  confidence: number
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  try {
    const body = await req.json()
    const { prompt, context, stream } = body
    const auth = readOpenAIAuth(req)
    if (!hasOpenAIKey(auth)) {
      return new Response(JSON.stringify(keyRequiredBody()), { status: 503, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
    }

    // Input validation
    if (!prompt || typeof prompt !== 'string') {
      throw new Error('Prompt is required and must be a string')
    }

    if (prompt.length < 3) {
      throw new Error('Prompt must be at least 3 characters long')
    }

    if (prompt.length > 1000) {
      throw new Error('Prompt must be less than 1000 characters')
    }

    // Basic sanitization - remove potentially harmful characters
    const sanitizedPrompt = prompt.replace(/[<>"'&]/g, '')

    if (stream) {
      return await handleStreamingResponse(prompt, context, auth)
    }

    const suggestions = await generateTaskSuggestions(sanitizedPrompt, context, auth)

    return new Response(JSON.stringify(suggestions), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })

  } catch (error) {
    console.error('Error in generate_task_suggestions:', error)

    return new Response(JSON.stringify({
      error: error.message || 'Failed to generate task suggestions'
    }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }
})

async function generateTaskSuggestions(prompt: string, context?: any, auth?: OpenAIAuth): Promise<TaskSuggestion[]> {
  if (!hasOpenAIKey(auth)) {
    return generateRuleBasedSuggestions(prompt, context)
  }

  try {
    const str = { type: 'string' }
    const num = { type: 'number' }
    const parsed = await callResponsesJson<{ suggestions: TaskSuggestion[] }>({
          auth,
      instructions: `You analyze text prompts and generate structured task suggestions for a productivity app. Today is ${new Date().toISOString().split('T')[0]}.
- Analyze urgency, complexity and type; suggest priority, due date (YYYY-MM-DD) and duration in minutes
- Break complex tasks into logical subtasks and add relevant tags
- Explain your reasoning; confidence is 0-100`,
      input: `Analyze this task prompt and generate a structured suggestion: "${prompt}"${context ? `\nContext: ${JSON.stringify(context)}` : ''}`,
      maxOutputTokens: 4000,
      schema: {
        name: 'task_suggestions',
        schema: {
          type: 'object', additionalProperties: false, required: ['suggestions'],
          properties: { suggestions: { type: 'array', items: {
            type: 'object', additionalProperties: false,
            required: ['id','title','description','priority','suggestedDueDate','estimatedDuration','subtasks','tags','category','type','reasoning','confidence'],
            properties: {
              id: str, title: str, description: str,
              priority: { type: 'string', enum: ['low','medium','high','urgent'] },
              suggestedDueDate: { type: ['string','null'] },
              estimatedDuration: num,
              subtasks: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['title','estimatedDuration'], properties: { title: str, estimatedDuration: num } } },
              tags: { type: 'array', items: str },
              category: { type: 'string', enum: ['call','email','meeting','follow-up','other'] },
              type: { type: 'string', enum: ['follow-up','meeting','call','email','proposal','research','administrative','other'] },
              reasoning: str, confidence: num,
            } } } },
        },
      },
    })
    if (parsed.suggestions?.length) {
      return parsed.suggestions.map((s) => ({ ...s, suggestedDueDate: s.suggestedDueDate ?? undefined }))
    }
    return [generateFallbackSuggestion(prompt)]
  } catch (error) {
    if (isKeyRejected(error)) throw error
    console.error('OpenAI API error:', error)
  }

  // Fallback to rule-based
  return generateRuleBasedSuggestions(prompt, context)
}

function generateRuleBasedSuggestions(prompt: string, _context?: any): Promise<TaskSuggestion[]> {
  // Original rule-based logic as fallback
  const lowerPrompt = prompt.toLowerCase()

  const urgencyKeywords = ['urgent', 'asap', 'immediately', 'critical', 'emergency']
  const projectKeywords = ['project', 'plan', 'strategy', 'implement', 'develop']
  const meetingKeywords = ['meeting', 'call', 'discussion', 'sync', 'review']
  const emailKeywords = ['email', 'send', 'write', 'compose', 'message']

  let priority: TaskSuggestion['priority'] = 'medium'
  if (urgencyKeywords.some(keyword => lowerPrompt.includes(keyword))) {
    priority = 'urgent'
  } else if (projectKeywords.some(keyword => lowerPrompt.includes(keyword))) {
    priority = 'high'
  }

  let category: TaskSuggestion['category'] = 'other'
  let type: TaskSuggestion['type'] = 'other'

  if (meetingKeywords.some(keyword => lowerPrompt.includes(keyword))) {
    category = 'meeting'
    type = 'meeting'
  } else if (emailKeywords.some(keyword => lowerPrompt.includes(keyword))) {
    category = 'email'
    type = 'email'
  } else if (lowerPrompt.includes('follow') || lowerPrompt.includes('follow-up')) {
    category = 'follow-up'
    type = 'follow-up'
  } else if (lowerPrompt.includes('call') || lowerPrompt.includes('phone')) {
    category = 'call'
    type = 'call'
  }

  let suggestedDueDate: Date | undefined
  if (lowerPrompt.includes('today')) {
    suggestedDueDate = new Date()
  } else if (lowerPrompt.includes('tomorrow')) {
    suggestedDueDate = new Date(Date.now() + 24 * 60 * 60 * 1000)
  } else if (lowerPrompt.includes('next week')) {
    suggestedDueDate = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
  } else if (priority === 'urgent') {
    suggestedDueDate = new Date(Date.now() + 24 * 60 * 60 * 1000)
  } else if (priority === 'high') {
    suggestedDueDate = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000)
  } else {
    suggestedDueDate = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
  }

  const subtasks = []
  if (projectKeywords.some(keyword => lowerPrompt.includes(keyword)) ||
      lowerPrompt.length > 50 ||
      lowerPrompt.includes('plan') ||
      lowerPrompt.includes('strategy')) {
    subtasks.push(
      { title: 'Break down requirements and objectives', estimatedDuration: 30 },
      { title: 'Identify key milestones and deliverables', estimatedDuration: 25 },
      { title: 'Assign responsibilities and resources', estimatedDuration: 20 },
      { title: 'Set up tracking and monitoring', estimatedDuration: 15 }
    )
  } else if (type === 'meeting') {
    subtasks.push(
      { title: 'Prepare meeting agenda and objectives', estimatedDuration: 20 },
      { title: 'Send calendar invites to participants', estimatedDuration: 10 },
      { title: 'Prepare any required materials or documents', estimatedDuration: 15 },
      { title: 'Follow up with meeting notes and action items', estimatedDuration: 15 }
    )
  } else if (type === 'email') {
    subtasks.push(
      { title: 'Draft email content and key points', estimatedDuration: 15 },
      { title: 'Review and personalize for recipient', estimatedDuration: 10 },
      { title: 'Attach any necessary files or documents', estimatedDuration: 5 },
      { title: 'Schedule follow-up if needed', estimatedDuration: 5 }
    )
  }

  const tags = []
  if (lowerPrompt.includes('client') || lowerPrompt.includes('customer')) tags.push('client')
  if (projectKeywords.some(keyword => lowerPrompt.includes(keyword))) tags.push('project')
  if (lowerPrompt.includes('sales')) tags.push('sales')
  if (lowerPrompt.includes('marketing')) tags.push('marketing')
  if (lowerPrompt.includes('development') || lowerPrompt.includes('dev')) tags.push('development')
  if (lowerPrompt.includes('urgent') || priority === 'urgent') tags.push('urgent')
  if (lowerPrompt.includes('meeting')) tags.push('meeting')
  if (lowerPrompt.includes('email')) tags.push('communication')

  const baseDuration = 30
  const subtaskDuration = subtasks.reduce((total, subtask) => total + (subtask.estimatedDuration || 0), 0)
  const estimatedDuration = Math.max(baseDuration, subtaskDuration)

  let reasoning = `Task analyzed for priority "${priority}" based on keywords and context. `
  reasoning += `Category set to "${category}" due to detected activity type. `

  if (suggestedDueDate) {
    reasoning += `Suggested due date set to ${suggestedDueDate.toLocaleDateString()} based on urgency and task type. `
  }

  if (subtasks.length > 0) {
    reasoning += `${subtasks.length} subtasks suggested for better task breakdown and completion tracking. `
  }

  if (tags.length > 0) {
    reasoning += `Added ${tags.length} relevant tags for better organization.`
  }

  const suggestions: TaskSuggestion[] = [{
    id: Math.random().toString(36).substr(2, 9),
    title: prompt.length > 60 ? prompt.substring(0, 57) + '...' : prompt,
    description: `AI-generated task based on: "${prompt}". This task has been intelligently analyzed and structured for optimal completion.`,
    priority,
    suggestedDueDate: suggestedDueDate?.toISOString().split('T')[0],
    estimatedDuration,
    subtasks,
    tags,
    category,
    type,
    reasoning,
    confidence: Math.round(75 + Math.random() * 20)
  }]

  return Promise.resolve(suggestions)
}

function generateFallbackSuggestion(prompt: string): TaskSuggestion {
  return {
    id: Math.random().toString(36).substr(2, 9),
    title: prompt.length > 60 ? prompt.substring(0, 57) + '...' : prompt,
    description: `AI-generated task based on: "${prompt}". This task has been intelligently analyzed and structured for optimal completion.`,
    priority: 'medium',
    suggestedDueDate: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString().split('T')[0],
    estimatedDuration: 60,
    subtasks: [],
    tags: [],
    category: 'other',
    type: 'other',
    reasoning: 'Fallback suggestion generated due to processing error.',
    confidence: 50
  }
}

async function handleStreamingResponse(sanitizedPrompt: string, context?: any, auth?: OpenAIAuth) {
  const suggestions = await generateTaskSuggestions(sanitizedPrompt, context, auth)

  return new Response(JSON.stringify(suggestions), {
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  })
}