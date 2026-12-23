import { component, Markdoc, type AstroMarkdocConfig } from "@astrojs/markdoc/config";
import type { SchemaAttribute } from "@markdoc/markdoc";
import { slideAlignValues, type SlideSchema } from "./schemas/slide.ts";
import type { ImageContainerSchema } from "./schemas/image.ts";
import type { Answer } from "@core-types/quiz";
import type { MatchingGameSchema, OrderGameSchema } from "@schemas/games";
import type { ActivitySchema, BibliographySchema, DecisionButtonSchema, FlagSchema, TextInputSchema, YouTubeVideoSchema } from "@schemas/common";

type Project = 'web' | 'admin';
type AstroTagConfig = NonNullable<AstroMarkdocConfig['tags']>[string];
export type MarkdocTagDefinition = AstroTagConfig & {
  contextForLLM?: string;
  allowedChildren?: string[];
};
type MarkdocTagsFromAttributes = {
  [K in keyof typeof markdocTagAttributes]: AstroTagConfig;
};
// Iterate over each property of the schema (K in keyof TSchema)
export type TagAttributes<TSchema> = {
  [K in keyof TSchema]: Omit<SchemaAttribute, 'default'> & {
    // Force the default to be exactly of the type of that property in the schema
    default?: TSchema[K];
  };
};

/**
 * Single source of truth for all Markdoc tag definitions.
 * Using 'satisfies' validates conformity with Astro's types without widening the shape,
 * which preserves exact property types and descriptions for downstream consumption.
 */
export const markdocTagAttributes = {
  flag: {
    description: "Render a country flag icon (e.g. 'eu' for European Union, 'es' for Spain, etc.)",
    attributes: {
      country: { 
        type: String,
        required: true,
        description: "The country code: 'eu', 'es', etc. You can find a list of supported country codes here: https://icon-sets.iconify.design/circle-flags/",
      }
    } satisfies TagAttributes<FlagSchema>,
  },
  notranslate: {
    description: "Mark content to be ignored by the LLM translation process, and preserved as-is in any translated versions.",
  },
  slideshow: {
    description: "Render a slideshow component with the provided slides.",
    children: ['tag'],
    allowedChildren: ['slide', 'quiz'],
  },
  slide: {
    description: "Define a single slide for a slideshow component.",
    attributes: {
      title: {
        type: String,
        description: "The title of the slide.",
      },
      align: {
        type: String,
        description: "The alignment of the slide.",
        default: "center",
        matches: [...slideAlignValues],
      },
      hideNavigation: {
        type: Boolean,
        description: "If true, the navigation buttons will be hidden for this slide.",
        default: false,
      },
    } satisfies TagAttributes<SlideSchema>,
  },
  columns: {
    description: "Render a columns layout component with the provided column children.",
    children: ['tag'],
    allowedChildren: ['column'],
  },
  column: {
    description: "Define a single column for a columns layout component.",
  },
  imageContainer: {
    description: "Set an image container to be able to customize the given image (e.g. width, height, crop). Important: You must ONLY provide a SINGLE image inside this container. Anything else will be ignored and not rendered on the website.",
    attributes: {
      title: {
        type: String,
        description: "The title of the image, for accessibility purposes (e.g. 'A beautiful landscape').",
      },
      width: {
        type: Number,
        description: "The width of the image in pixels.",
        default: 300,
      },
      height: {
        type: Number,
        description: "The height of the image in pixels.",
        default: 300,
      },
      crop: {
        type: Object, // Note: Markdoc does not support nested objects in attributes, so we define it as an Object type here, but the actual structure is defined in the ImageContainerSchema interface, and validation is made by both Keystatic and the Image.astro component.
        description: "Cropping options for the image.",
      },
    } satisfies TagAttributes<ImageContainerSchema>,
  },
  quiz: {
    description: "Render a quiz component with the provided questions.",
    contextForLLM: "Place quizzes directly inside a slideshow, not inside a slide. Use one quiz for consecutive evaluation question/answer slides and sequential multiple-choice or reflection questions. Omit cover=true when the slideshow already has an opening title slide. For open-ended, no-wrong-answer sequences, strip A)/B)-style prefixes when appropriate, set isCorrect=true on every option, and give each a brief supportive explanation in the content language. Write each question as a question tag wrapping its prompt content and one answer tag per option. Put each question's main illustration, excluding header logos, inside the question body before the answer tags. Only add images or pictograms inside answer tags when every option has a matching one; never attach an Answer-slide image to only one option.",
    children: ['tag'],
    allowedChildren: ['question'],
    attributes: {
      cover: {
        type: Boolean,
        default: false,
        description: "Whether to render the default quiz cover slide before the first question.",
      },
    },
  },
  question: {
    description: "Define a single question for a quiz component. Wraps the prompt content followed by its answer tags.",
    contextForLLM: "Write the prompt as normal Markdown inside the question tag, then add one answer tag per option as a direct child. The prompt Markdown and media (images, pictograms, imageContainer, columns) live alongside the answer blocks. Use **bold** for Easy Read emphasis in prompts and answers. Put every opening and closing question and answer tag on its own line, and never nest answer tags inside columns or other tags. Syntax:\n{% question %}\nWhat do you take to the **pharmacy**?\n\n{% answer isCorrect=true explanation=\"The pharmacist needs it.\" %}\nMy **prescription**\n{% /answer %}\n{% answer isCorrect=false %}\nMy television\n{% /answer %}\n{% /question %}\nFor sequential 'Question N' or 'True or False N' and 'Answer N' slides, combine each pair into one question inside a quiz block placed directly inside slideshow (not inside a slide tag). Set isCorrect according to the answer slide. Never add an image from an 'Answer N' slide to only one answer, because that reveals the correct answer before the learner clicks. Only add images or pictograms to answers when every option has a corresponding one, such as the shared True and False icons from the instructions slide. Put any extra feedback in the correct answer's explanation.",
    selfClosing: false,
    allowedChildren: ['answer'],
  },
  answer: {
    description: "Define one answer option. Use only as a direct child of a question tag.",
    contextForLLM: "Write the option as Markdown inside the tag, with the opening and closing tags on their own lines. The body may contain **bold** text, images, pictograms, and columns. Set isCorrect=true for every correct option; for open-ended questions with no wrong answer, set it on every option. explanation is plain text without Markdown, shown as feedback after the learner chooses.",
    selfClosing: false,
    attributes: {
      isCorrect: {
        type: Boolean,
        default: false,
        description: "Whether choosing this option counts as a correct answer.",
      },
      explanation: {
        type: String,
        description: "Plain-text feedback for this option.",
      },
    } satisfies TagAttributes<Answer>,
  },
  youtubeVideo: {
    description: "Insert a YouTube video into the content.",
    attributes: {
      videoId: {
        type: String,
        required: true,
        description: "The unique identifier (ID) for the YouTube video (e.g., 'dQw4w9WgXcQ'). The ID can be found at the end of the URL of the video.",
      },
      title: {
        type: String,
        description: "The title of the YouTube video for accessibility purposes.",
      },
    } satisfies TagAttributes<YouTubeVideoSchema>,
  },
  orderGame: {
    description: "Render an order game component with the provided items.",
    contextForLLM: "Use orderGame for interactive on-screen activities where learners put items into one correct order, such as steps, timelines, or story cards that form a sequence. The word 'card' or an instruction to shuffle does not make such an activity a flashcard: flashcard is only for printable, cuttable physical cards. List at least two items in the correct order, because the component shuffles them itself. Use one orderGame for each independent sequence or story.",
    attributes: {
      items: {
        type: Array,
        required: true,
        description: "The items to be ordered in the game.",
      },
    } satisfies TagAttributes<OrderGameSchema>,
  },
  matchingGame: {
    description: "Render a matching game component with the provided pairs.",
    attributes: {
      pairs: {
        type: Array,
        required: true,
        description: "The pairs of items to be matched in the game.",
      },
    } satisfies TagAttributes<MatchingGameSchema>,
  },
  decisionButton: {
    description: "An interactive button that navigates to a specific slide when clicked. It accepts any visual content inside (text, images, pictograms).",
    attributes: {
      targetSlide: {
        type: Number,
        required: true,
        description: "The number of the slide to jump to (e.g., 3).",
      }
    } satisfies TagAttributes<DecisionButtonSchema>,
  },
  textInput: {
    description: "A multiline text input for an answer or reflection.",
    attributes: {
      label: {
        type: String,
        description: "Accessible name for this answer, in the content language. Match the visible prompt and distinguish multiple inputs.",
      },
      maxCharacters: {
        type: Number,
        default: 500,
        description: "Maximum number of characters allowed for feedback.",
      },
    } satisfies TagAttributes<TextInputSchema>,
  },
  activity: {
    description: "Group written prompts and inputs for shared AI feedback.",
    contextForLLM: "Wrap related visible written prompts and one or more textInput blocks in one full-width activity at the slide root, outside columns. Give each input a concise accessible label in the content language, and provide English contextForAI guidance for evaluating all inputs together while accepting personal answers when appropriate.",
    attributes: {
      contextForAI: {
        type: String,
        required: true,
        description: "English instructions for evaluating all responses together, used when AI integration is enabled.",
      },
    } satisfies TagAttributes<ActivitySchema>,
  },
  bibliography: {
    description: "Group bibliography, references, sources, or further-reading entries under an accessible heading.",
    contextForLLM: "Use bibliography for bibliography, references, sources, or further-reading sections. It works standalone (e.g. at the end of an article, post, or page) or inside a slide. Write each entry as a Markdown list item, using descriptive link text instead of raw URL text whenever a description is available. Preserve all source wording and URLs verbatim, and never invent titles or citation details. Omit title to use the localized default heading, and do not repeat that heading inside the tag. Syntax:\n{% bibliography %}\n- [Author (Year), Title of the work](https://example.org/work)\n{% /bibliography %}",
    selfClosing: false,
    attributes: {
      title: {
        type: String,
        description: "Optional plain-text heading, in the content language. Defaults to a localized heading.",
      },
    } satisfies TagAttributes<BibliographySchema>,
  },
  flashcard: {
    description: "Render a printable, cuttable physical classroom game card with an icon and a color.",
    contextForLLM: "Use flashcards exclusively for sets of printable, cuttable physical classroom game cards that learners hold up or select, such as 2–4 cards showing actions, feelings, needs, or scenarios. A title containing 'card', a visual frame, instructions, tips, or callouts alone do not justify a flashcard.",
    attributes: {
      icon: {
        type: String,
        required: false,
        description: 'Icon or descriptive emoji for the card (e.g., "📚" for a study card, "💡" for an idea card).',
      },
      color: {
        type: String,
        required: false,
        default: 'var(--color-primary)',
        description: 'Primary color of the card border (HEX, name, or CSS variable).',
      },
    },
  }
} satisfies Record<string, MarkdocTagDefinition>;

/**
 * Generates the full Markdoc tag configuration with resolution paths mapped
 * according to the consuming project location in the monorepo.
 */
export function getMarkdocTags(fromProject: Project = 'web'): AstroMarkdocConfig['tags'] {
  return {
    // Use the spread operator to include all tag definitions from the base configuration
    ...markdocTagAttributes,
    flag: {
      // Use the spread operator to include all attribute definitions for the 'flag' tag
      // we need to do this again because the flag object is being completely replaced here,
      // since the spread operator only does a shallow copy,
      // so redefining the flag property does NOT merge the original flag object with the new one, it replaces it entirely,
      // which is why we need to re-include its attributes
      ...markdocTagAttributes.flag,
      render: component(getPathPrefixAcrossProjects(fromProject, 'web') + 'src/components/markdoc/shared/Flag.astro'),
    },
    slideshow: {
      ...markdocTagAttributes.slideshow,
      transform(node, config) {
        for (const child of node.children) {
          if (child.tag === 'quiz') {
            child.attributes.embedded = true;
          }
        }

        return new Markdoc.Tag(
          config.tags?.slideshow?.render,
          node.transformAttributes(config),
          node.transformChildren(config)
        );
      },
      render: component(getPathPrefixAcrossProjects(fromProject, 'web') + 'src/components/markdoc/slides/Slideshow.astro'),
    },
    slide: {
      ...markdocTagAttributes.slide,
      render: component(getPathPrefixAcrossProjects(fromProject, 'web') + 'src/components/markdoc/slides/Slide.astro'),
    },
    columns: {
      ...markdocTagAttributes.columns,
      render: component(getPathPrefixAcrossProjects(fromProject, 'web') + 'src/components/markdoc/columns/Columns.astro'),
    },
    column: {
      ...markdocTagAttributes.column,
      render: component(getPathPrefixAcrossProjects(fromProject, 'web') + 'src/components/markdoc/columns/Column.astro'),
    },
    imageContainer: {
      ...markdocTagAttributes.imageContainer,
      render: component(getPathPrefixAcrossProjects(fromProject, 'web') + 'src/components/markdoc/shared/Image.astro'),
      transform(node, config) {
        // Obtain the attributes that the user configured in Keystatic (width, cropTop, etc.)
        const attributes = node.transformAttributes(config);

        // console.log('imageContainer node:', node);
        // console.log('imageContainer attributes:', attributes);
        
        let childImageSrc = null;
        let childImageAlt = null;

        // Recursive function to find the first markdown image inside the container and extract its src and alt attributes.
        // Any other elements inside, including other images, will be ignored.
        function findImage(n : typeof node) {
          // console.log('findImage node:', n);
          if (n.type === 'image') {
            childImageSrc = n.attributes.src;
            childImageAlt = n.attributes.alt;
            return true;
          }
          if (n.children) {
            for (const child of n.children) {
              if (findImage(child)) return true;
            }
          }
          return false;
        }

        findImage(node);

        // console.log('childImageSrc:', childImageSrc);
        // console.log('childImageAlt:', childImageAlt);

        // Return a new Tag node for Astro,
        // merging the crop attributes with the src of the image.
        const newTag = new Markdoc.Tag(
          // NOTE: We cannot use this.render directly here because of is a known issue in @astrojs/markdoc that has been fixed but not yet released.
          // This is the workaround, as indicated by the issue OP, until the fix is released and we can use this.render directly.
          // (See: https://github.com/withastro/astro/issues/17458)
          // (also see a test case from the Astro repo that demonstrates this issue: https://github.com/withastro/astro/blob/b01a6921cd8be574db2d82a6d2bbde7c7d319295/packages/integrations/markdoc/test/fixtures/render-this-context/markdoc.config.ts)
          config.tags?.imageContainer?.render,
          {
            ...attributes,
            imageSrc: childImageSrc,
            alt: childImageAlt,
          },
          [] // By returning an empty array, we ensure that the original children of the imageContainer are not rendered, effectively ignoring any other content inside the container. And because we are adding the image src and alt as attributes to the imageContainer tag, the Image.astro component can then render the image with the specified attributes.
        );
        // console.log('New tag:', newTag);
        return newTag;
      }
    },
    quiz: {
      ...markdocTagAttributes.quiz,
      attributes: {
        ...markdocTagAttributes.quiz.attributes,
        embedded: {
          type: Boolean,
          render: 'embedded',
          default: false,
        },
      },
      render: component(getPathPrefixAcrossProjects(fromProject, 'web') + 'src/components/markdoc/quiz/Quiz.astro'),
    },
    question: {
      ...markdocTagAttributes.question,
      render: component(getPathPrefixAcrossProjects(fromProject, 'web') + 'src/components/markdoc/quiz/Question.astro'),
      validate(node) {
        const directAnswers = node.children.filter(isAnswerTag).length;
        const allAnswers = [...node.walk()].filter(isAnswerTag).length;
        if (directAnswers > 0 && directAnswers === allAnswers) return [];
        return [{
          id: 'invalid-question-answers',
          level: 'error',
          message: 'A question needs at least one answer tag, and every answer tag must be a direct child of the question, with its opening and closing tags on their own lines.',
        }];
      },
      transform(node, config) {
        const promptId = `question-${crypto.randomUUID()}`;
        const answerNodes = node.children.filter(isAnswerTag);
        const answers: Answer[] = answerNodes.map((answer) => {
          const { isCorrect, explanation } = answer.transformAttributes(config);
          return { isCorrect: isCorrect === true, explanation };
        });

        // NOTE: config.tags.<tag>.render is used instead of this.render (see the imageContainer workaround above).
        return new Markdoc.Tag(
          config.tags?.question?.render,
          { answers, promptId },
          [
            new Markdoc.Tag(
              'div',
              { class: 'question-prompt', id: promptId },
              node.children.filter((child) => !isAnswerTag(child)).flatMap((child) => Markdoc.transform(child, config)),
            ),
            new Markdoc.Tag(
              'div',
              { class: 'buttons' },
              answerNodes.map((answer, index) => new Markdoc.Tag(
                config.tags?.answer?.render,
                { number: index + 1 },
                answer.transformChildren(config),
              )),
            ),
          ],
        );
      },
    },
    answer: {
      ...markdocTagAttributes.answer,
      render: component(getPathPrefixAcrossProjects(fromProject, 'web') + 'src/components/markdoc/quiz/Answer.astro'),
      validate(_node, config) {
        // Only the ancestor is checked here: `question` already rejects answers that are not its direct children.
        if (config.validation?.parents?.some(isQuestionTag)) return [];
        return [{
          id: 'answer-outside-question',
          level: 'error',
          message: 'An answer tag can only be used inside a question tag.',
        }];
      },
    },
    youtubeVideo: {
      ...markdocTagAttributes.youtubeVideo,
      render: component(getPathPrefixAcrossProjects(fromProject, 'web') + 'src/components/markdoc/shared/YouTubeVideo.astro'),
    },
    orderGame: {
      ...markdocTagAttributes.orderGame,
      render: component(getPathPrefixAcrossProjects(fromProject, 'web') + 'src/components/markdoc/games/OrderGame.astro'),
    },
    matchingGame: {
      ...markdocTagAttributes.matchingGame,
      render: component(getPathPrefixAcrossProjects(fromProject, 'web') + 'src/components/markdoc/games/MatchingGame.astro'),
    },
    decisionButton: {
      ...markdocTagAttributes.decisionButton,
      render: component(getPathPrefixAcrossProjects(fromProject, 'web') + 'src/components/markdoc/slides/DecisionButton.astro'),
    },
    textInput: {
      ...markdocTagAttributes.textInput,
      render: component(getPathPrefixAcrossProjects(fromProject, 'web') + 'src/components/markdoc/shared/TextInput.astro'),
    },
    activity: {
      ...markdocTagAttributes.activity,
      render: component(getPathPrefixAcrossProjects(fromProject, 'web') + 'src/components/markdoc/shared/Activity.astro'),
    },
    bibliography: {
      ...markdocTagAttributes.bibliography,
      render: component(getPathPrefixAcrossProjects(fromProject, 'web') + 'src/components/markdoc/shared/Bibliography.astro'),
    },
    flashcard: {
      ...markdocTagAttributes.flashcard,
      render: component(getPathPrefixAcrossProjects(fromProject, 'web') + 'src/components/markdoc/shared/Flashcard.astro'),
    },
  } satisfies AstroMarkdocConfig['tags'] & MarkdocTagsFromAttributes;
}

function isAnswerTag(node: { type: string; tag?: string }): boolean {
  return node.type === 'tag' && node.tag === 'answer';
}

function isQuestionTag(node: { type: string; tag?: string }): boolean {
  return node.type === 'tag' && node.tag === 'question';
}

/**
 * Calculates relative path adjustments across packages inside the monorepo infrastructure.
 */
function getPathPrefixAcrossProjects(fromProject: Project, toProject: Project): string {
  return fromProject === toProject ? './' : `../${toProject}/`;
}