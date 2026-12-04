import { needsTldrawKey, startStartupCapture, stopStartupCapture } from './startupCapture'

if (!needsTldrawKey) startStartupCapture()

void import('./main').catch((error) => {
  stopStartupCapture()
  console.error(error)
  document.getElementById('root')!.textContent = 'Could not load Live Canvas. Reopen it to retry.'
})
