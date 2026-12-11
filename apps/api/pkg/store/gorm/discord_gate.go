package gormstore

import "github.com/League-fun/leaguefun/apps/api/pkg/pgarray"

func nonNilStringArray(values pgarray.StringArray) pgarray.StringArray {
	if values == nil {
		return pgarray.StringArray{}
	}
	return values
}
