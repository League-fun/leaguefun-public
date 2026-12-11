package handlers

import "time"

func (app *App) SetClockForTest(now func() time.Time) {
	app.now = now
}
