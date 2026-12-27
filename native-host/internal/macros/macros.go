package macros

import (
	"errors"
	"io"
	"github.com/sh-sunfaded/rinka/native-host/internal/model"
)

const Mask = "***"
type SavedMacro struct { Name string `json:"name"`; Steps []model.MacroStep `json:"steps"` }
type Summary struct { Name string `json:"name"`; StepCount int `json:"stepCount"`; Mode string `json:"mode"` }
func ValidateName(any) (string, error) { return "", errors.New("not implemented") }
func PathForHome(string) string { return "" }
func List(string) ([]Summary, error) { return nil, errors.New("not implemented") }
func Load(string, any) (SavedMacro, error) { return SavedMacro{}, errors.New("not implemented") }
func Show(string, any, bool) (SavedMacro, error) { return SavedMacro{}, errors.New("not implemented") }
func Add(string, any, any) (Summary, error) { return Summary{}, errors.New("not implemented") }
func Delete(string, any) error { return errors.New("not implemented") }
func MaskMacro(SavedMacro) (SavedMacro, error) { return SavedMacro{}, errors.New("not implemented") }
func CLI([]string, string, io.Reader) (string, error) { return "", errors.New("not implemented") }
