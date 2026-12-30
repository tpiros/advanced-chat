/**
 * Speech to text for the message box. Returns null where the browser can't do it.
 * Some browsers, Chrome included, send the audio to their own servers.
 */
export function createDictation({ onText, onStateChange, onError }) {
  const Recognition = window.SpeechRecognition ?? window.webkitSpeechRecognition;
  if (!Recognition) return null;

  const recognition = new Recognition();
  recognition.continuous = true;
  recognition.interimResults = true;
  recognition.lang = navigator.language;
  let listening = false;
  let before = '';

  recognition.onstart = () => {
    listening = true;
    onStateChange(true);
  };
  recognition.onend = () => {
    listening = false;
    onStateChange(false);
  };
  recognition.onresult = (event) => {
    const spoken = [...event.results].map((result) => result[0].transcript).join('');
    onText(before + spoken);
  };
  recognition.onerror = (event) => {
    if (event.error === 'not-allowed') onError('Allow the microphone in your browser to dictate.');
    else if (event.error !== 'aborted' && event.error !== 'no-speech') onError(`Dictation stopped: ${event.error}.`);
  };

  return {
    toggle(currentText) {
      if (listening) return recognition.stop();
      before = currentText && !/\s$/.test(currentText) ? `${currentText} ` : currentText;
      recognition.start();
    },
    stop() {
      if (listening) recognition.abort();
    },
  };
}
