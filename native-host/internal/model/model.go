package model

import "errors"

type PageRequest struct { Offset int64; Limit int64; Explicit bool }
type AddonPage struct { Offset int64; Total int64; Truncated bool; NextOffset *int64 }
type TabInfo struct { TabID int64 `json:"tabId"`; URL string `json:"url"`; Title string `json:"title"`; Active bool `json:"active"` }
type OperationNavigation struct { Tab TabInfo `json:"tab"`; TabAfter *TabInfo `json:"tabAfter"`; Navigation string `json:"navigation"` }
type MacroStep struct { Call string `json:"call"`; Tab string `json:"tab,omitempty"`; Args map[string]any `json:"args"`; Expect map[string]any `json:"expect,omitempty"` }

func (s *MacroStep) UnmarshalJSON([]byte) error { return errors.New("not implemented") }
func RequireAddonPage(any, PageRequest, string) (AddonPage, error) { return AddonPage{}, errors.New("not implemented") }
func Operation(any, int64) (OperationNavigation, bool) { return OperationNavigation{}, false }
func Marshal(any) ([]byte, error) { return nil, errors.New("not implemented") }
func StringLength(string) int { return 0 }
