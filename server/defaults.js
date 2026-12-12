'use strict';
// Default content and configuration for a new session.

const ACTIVITY_ORDER = ['icebreaker', 'story', 'challenge', 'final'];

const ACTIVITY_META = {
  lobby: {
    title: 'Welcome',
    emoji: '👋',
    instructions: 'Open the participant link on your phone or in another tab and enter your name.',
  },
  icebreaker: {
    title: 'Icebreakers',
    emoji: '🧊',
    instructions: 'Tap “I’ll go!” on your device to volunteer. When you’re picked, you get time to prepare, then time to speak.',
  },
  story: {
    title: 'Story Chain',
    emoji: '📖',
    instructions: 'Group A nominates storytellers. Each one picks up where the last one stopped.',
  },
  challenge: {
    title: '60-Second Challenge',
    emoji: '⏱️',
    instructions: 'Group B nominates speakers. Get a topic, speak for 60 seconds: make your point, give an example, wrap it up.',
  },
  final: {
    title: 'Final Round',
    emoji: '🎤',
    instructions: 'Everyone who hasn’t spoken yet gets the mic. Short, spontaneous, fun.',
  },
  wrapup: {
    title: 'That’s a wrap!',
    emoji: '🎉',
    instructions: 'Thank you for speaking up today.',
  },
};

const ICEBREAKER_PROMPTS = [
  'If your personality were a food, what would it be?',
  'If you could instantly become an expert in something, what would you choose?',
  "If you could borrow one person's brain for a day, whose would it be?",
  'What is the best piece of advice you have ignored?',
  'If you had to give a talk with no slides and no notes, what would it be about?',
  'Which small everyday thing deserves its own award?',
  'What did you believe as a child that makes you laugh now?',
  'If you could have dinner with your future self, what would you ask first?',
  'What is a food combination you love that others find strange?',
  'If your phone could talk, what would it say about you?',
  'What is something new you tried recently, and how did it go?',
  'If you could live in any film or book for a week, which one would you choose?',
  'What is a small win from this month that you are proud of?',
  'If you could make one rule that everyone had to follow for a day, what would it be?',
  'Who has taught you something important without knowing it?',
];

const STORY_PROMPT = 'You wake up one morning and discover that everyone in the world can hear your thoughts…';

const FINAL_PROMPTS = [
  'What is one tiny thing that instantly improves your day?',
  "If you could add one subject to every school's curriculum, what would it be?",
  'What is something people take too seriously?',
  'If your week had a title, what would it be?',
  'What is one opinion you have that might surprise people?',
  "What is something you would love to try if you weren't afraid of looking silly?",
  'If you could give everyone one free skill, what would it be?',
  'What is one thing that makes an ordinary day memorable?',
];

const TOPICS = {
  'Everyday life': [
    'Why mornings should start later.',
    "A small habit that can change someone's day.",
    'Is being busy the same as being productive?',
    'Why everyone should learn to cook one meal.',
    'The case for doing nothing sometimes.',
    'Why punctuality matters.',
    'One everyday inconvenience I would eliminate.',
    'A skill everyone should learn before turning 25.',
  ],
  Imagination: [
    'If animals could talk, which animal would be the rudest?',
    'If I could invent a new festival.',
    'If I had to live in a fictional world.',
    'A completely unnecessary invention I would love.',
    'If my life had a pause button.',
    'If I could swap lives with a fictional character.',
    'If everyone had a personal theme song.',
    'If I could introduce one new rule to the world.',
  ],
  'Personal growth': [
    'Something I changed my mind about.',
    'Why failure can be useful.',
    'A piece of advice I disagree with.',
    'What confidence actually means to me.',
    'One skill I want to improve and why.',
    'Why asking questions is underrated.',
    'The difference between comfort and happiness.',
    'Something I wish I had learned earlier.',
  ],
  Communication: [
    'What makes someone a good listener?',
    'Why misunderstandings happen.',
    'How to disagree without making it personal.',
    'The most underrated communication skill.',
    'Why first impressions can be misleading.',
    'What makes a story memorable?',
    'Why silence can be useful in a conversation.',
    'How to make a nervous person feel comfortable.',
  ],
  'Work and society': [
    'Should schools teach practical life skills?',
    'Is social media making us more connected?',
    'What makes a great teammate?',
    'Why curiosity matters at work.',
    'Is competition always helpful?',
    'One thing I would change about college.',
    'Why feedback can be uncomfortable but useful.',
    'What makes a workplace a good place to learn?',
  ],
};

const JUDGING = {
  criteria: ['Clarity', 'Confidence', 'Relevance to the topic', 'Structure and coherence'],
  max: 5,
};

function defaultConfig(key) {
  switch (key) {
    case 'icebreaker':
      return {
        target: 15,
        prompts: ICEBREAKER_PROMPTS.slice(),
        perPromptTargets: ICEBREAKER_PROMPTS.map(() => 1),
        currentPrompt: 0,
        prepSeconds: 45,
        timerSeconds: 50,
        groupASize: 10,
        groupBSize: 5,
      };
    case 'story':
      return { target: 10, prompt: STORY_PROMPT, nominationLimit: 1, timerSeconds: 60 };
    case 'challenge':
      return { target: 5, nominationLimit: 1, timerSeconds: 60, prepSeconds: 45, categories: Object.keys(TOPICS), currentTopicId: null };
    case 'final':
      return { target: 0, prompts: FINAL_PROMPTS.slice(), currentPrompt: 0, prepSeconds: 30, timerSeconds: 60 };
    default:
      return {};
  }
}

module.exports = {
  ACTIVITY_ORDER,
  ACTIVITY_META,
  ICEBREAKER_PROMPTS,
  STORY_PROMPT,
  FINAL_PROMPTS,
  TOPICS,
  JUDGING,
  defaultConfig,
};
